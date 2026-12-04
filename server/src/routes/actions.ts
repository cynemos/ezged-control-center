import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ACTION_KINDS, ACTIONS_AGENT_MIN, actionSettings, CLEANUP_SETS, isActionKind, KIND_AGENT_MIN, REBOOT_SPEC_RE, saveActionSettings } from '../actions.js';
import { HARDWARE_RISK_SQL } from '../alerts.js';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { versionAtLeast } from '../ssl.js';
import type { Inventory, Snapshot } from '../types.js';

const UUID_RE = /^[0-9a-f-]{36}$/i;

interface ActionRow {
  id: string;
  kind: string;
  target: string | null;
  source: string;
  requested_by: string | null;
  status: string;
  message: string | null;
  requested_at: Date;
  updated_at: Date;
}

/** Aperçu du nettoyage, calculé par l'agent à chaque inventaire (toutes les heures). */
function cleanupView(inv: Inventory | null, at: Date | null, agentOk: boolean) {
  const c = inv?.cleanup;
  const raw = c && Array.isArray(c.sets) ? c.sets : c?.sets ? [c.sets as unknown as NonNullable<typeof c>['sets'][number]] : [];
  const byKey = new Map(raw.filter((x) => x && typeof x.key === 'string').map((x) => [x.key, x]));
  return {
    agentMin: KIND_AGENT_MIN.cleanup,
    agentOk,
    known: Boolean(c),
    computedAt: at,
    days: c?.days ?? 60,
    keepDumps: c?.keepDumps ?? 7,
    sets: Object.entries(CLEANUP_SETS).map(([key, label]) => {
      const x = byKey.get(key);
      const dirs = x?.dirs;
      return {
        key,
        label,
        dirs: Array.isArray(dirs) ? dirs.map(String) : typeof dirs === 'string' ? [dirs] : [],
        count: typeof x?.count === 'number' ? x.count : 0,
        bytes: typeof x?.bytes === 'number' ? x.bytes : 0,
      };
    }),
  };
}

/** Alertes matérielles critiques ouvertes (même masquées du bandeau) : un redémarrage pourrait ne pas aboutir. */
async function openHardwareRisks(db: Db, serverId: string): Promise<string[]> {
  const rows = await db.query<{ message: string }>(
    `SELECT a.message FROM alerts a WHERE a.server_id = $1 AND a.closed_at IS NULL AND a.severity = 'critical' AND ${HARDWARE_RISK_SQL}`,
    [serverId],
  );
  return rows.map((r) => r.message);
}

/** Redémarrage mensuel : état remonté par l'agent, et heures du dump et de Veeam pour repérer un chevauchement. */
async function rebootView(db: Db, serverId: string, snap: Snapshot | null, agentVersion: string | null) {
  return {
    agentMin: KIND_AGENT_MIN['reboot-schedule'],
    agentOk: versionAtLeast(agentVersion, KIND_AGENT_MIN['reboot-schedule']),
    current: snap?.rebootSchedule ?? null,
    dumpAt: snap?.backup?.lastAt ?? null,
    veeamAt: snap?.veeam?.runningSince ?? snap?.veeam?.lastAt ?? null,
    hardwareRisks: await openHardwareRisks(db, serverId),
  };
}

/** Routes des actions à distance (session requise : enregistrées dans le bloc privé). */
export function actionRoutes(priv: FastifyInstance, db: Db) {
  // Historique et actions possibles pour un serveur : services surveillés remontés par l'agent.
  priv.get<{ Params: { id: string } }>('/api/servers/:id/actions', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(404).send({ error: 'Introuvable' });
    const [srv] = await db.query<{ agent_version: string | null; snapshot: Snapshot | null; inventory: Inventory | null; inventory_at: Date | null }>(
      'SELECT agent_version, snapshot, inventory, inventory_at FROM servers WHERE id = $1',
      [req.params.id],
    );
    if (!srv) return reply.code(404).send({ error: 'Introuvable' });
    const history = await db.query<ActionRow>(
      `SELECT id, kind, target, source, requested_by, status, message, requested_at, updated_at
         FROM agent_actions WHERE server_id = $1 ORDER BY requested_at DESC LIMIT 20`,
      [req.params.id],
    );
    const services = (Array.isArray(srv.snapshot?.services) ? srv.snapshot.services : [])
      .filter((s) => s && s.status !== 'NotFound')
      .map((s) => ({ name: s.name, label: s.service ?? s.name, status: s.status }));
    return {
      agentMin: ACTIONS_AGENT_MIN,
      agentOk: versionAtLeast(srv.agent_version, ACTIONS_AGENT_MIN),
      autoRestart: actionSettings().autoRestart,
      kinds: ACTION_KINDS,
      services,
      cleanup: cleanupView(srv.inventory, srv.inventory_at, versionAtLeast(srv.agent_version, KIND_AGENT_MIN.cleanup)),
      reboot: await rebootView(db, req.params.id, srv.snapshot, srv.agent_version),
      history: history.map((h) => ({
        id: h.id,
        kind: h.kind,
        target: h.target,
        source: h.source,
        requestedBy: h.requested_by,
        status: h.status,
        message: h.message,
        requestedAt: h.requested_at,
        updatedAt: h.updated_at,
      })),
    };
  });

  // Demande d'action : exécutée par l'agent à son rapport suivant (une minute au plus).
  priv.post<{ Params: { id: string }; Body: { kind?: string; target?: string } }>(
    '/api/servers/:id/actions',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      if (!UUID_RE.test(req.params.id)) return reply.code(404).send({ error: 'Introuvable' });
      const kind = req.body?.kind;
      if (!isActionKind(kind)) return reply.code(400).send({ error: 'Action inconnue' });
      const [srv] = await db.query<{ agent_version: string | null; snapshot: Snapshot | null }>(
        'SELECT agent_version, snapshot FROM servers WHERE id = $1',
        [req.params.id],
      );
      if (!srv) return reply.code(404).send({ error: 'Introuvable' });
      if (!versionAtLeast(srv.agent_version, KIND_AGENT_MIN[kind])) {
        return reply.code(400).send({ error: `Agent ${srv.agent_version ?? '?'} : version ${KIND_AGENT_MIN[kind]} requise` });
      }
      let target: string | null = null;
      if (kind === 'restart-service') {
        // Seulement un service surveillé par l'agent (Apache, EzGED, MySQL...), jamais un nom libre.
        const names = (Array.isArray(srv.snapshot?.services) ? srv.snapshot.services : []).map((s) => s?.name).filter(Boolean);
        target = String(req.body?.target ?? '');
        if (!names.includes(target)) return reply.code(400).send({ error: 'Service non surveillé sur ce serveur' });
      }
      if (kind === 'cleanup') {
        // Catégories connues seulement, dédoublonnées et remises dans l'ordre : l'agent revérifie la liste.
        const asked = new Set(String(req.body?.target ?? '').split(',').map((k) => k.trim()));
        const keys = Object.keys(CLEANUP_SETS).filter((k) => asked.has(k));
        if (!keys.length || [...asked].some((k) => k && !Object.prototype.hasOwnProperty.call(CLEANUP_SETS, k))) {
          return reply.code(400).send({ error: 'Catégories de nettoyage invalides' });
        }
        target = keys.join(',');
      }
      if (kind === 'reboot-schedule') {
        target = String(req.body?.target ?? '');
        if (!REBOOT_SPEC_RE.test(target)) return reply.code(400).send({ error: 'Créneau invalide (ex. FIRST SUN 23:00)' });
        // Disque ou RAID en alerte critique, corruption MariaDB : un serveur qui redémarre peut ne pas revenir.
        const risks = await openHardwareRisks(db, req.params.id);
        if (risks.length)
          return reply.code(409).send({ error: `Risque matériel critique ouvert, redémarrage planifié refusé : ${risks[0]}` });
      }
      // Un seul nettoyage à la fois, quelles que soient les catégories ; une seule demande de
      // planification ou suppression du redémarrage mensuel à la fois.
      const group = kind === 'reboot-schedule' || kind === 'reboot-unschedule' ? ['reboot-schedule', 'reboot-unschedule'] : [kind];
      const [busy] = await db.query(
        `SELECT 1 FROM agent_actions WHERE server_id = $1 AND kind = ANY($2::text[])
            AND (kind IN ('cleanup', 'reboot-schedule', 'reboot-unschedule') OR target IS NOT DISTINCT FROM $3)
            AND status IN ('pending', 'running')`,
        [req.params.id, group, target],
      );
      if (busy) return reply.code(409).send({ error: 'Cette action est déjà en attente ou en cours' });
      const id = randomUUID();
      await db.query(
        `INSERT INTO agent_actions (id, server_id, kind, target, source, requested_by, status) VALUES ($1, $2, $3, $4, 'console', $5, 'pending')`,
        [id, req.params.id, kind, target, config.adminUser],
      );
      req.log.info({ serverId: req.params.id, kind, target }, 'Action à distance demandée');
      return { id };
    },
  );

  // Annulation d'une action pas encore remise à l'agent.
  priv.post<{ Params: { id: string } }>('/api/actions/:id/cancel', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(404).send({ error: 'Introuvable' });
    const rows = await db.query("DELETE FROM agent_actions WHERE id = $1 AND status = 'pending' RETURNING id", [req.params.id]);
    if (!rows.length) return reply.code(409).send({ error: 'Action déjà remise à l’agent ou terminée' });
    return { ok: true };
  });

  priv.get('/api/settings/actions', async () => ({ ...actionSettings(), agentMin: ACTIONS_AGENT_MIN }));

  priv.put<{ Body: { autoRestart?: unknown } }>('/api/settings/actions', async (req, reply) => {
    try {
      await saveActionSettings(db, req.body ?? {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
    req.log.info({ autoRestart: actionSettings().autoRestart }, 'Redémarrage automatique des services modifié');
    return { ok: true };
  });
}
