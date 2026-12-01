import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ACTION_KINDS, ACTIONS_AGENT_MIN, actionSettings, isActionKind, saveActionSettings } from '../actions.js';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { versionAtLeast } from '../ssl.js';
import type { Snapshot } from '../types.js';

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

/** Routes des actions à distance (session requise : enregistrées dans le bloc privé). */
export function actionRoutes(priv: FastifyInstance, db: Db) {
  // Historique et actions possibles pour un serveur : services surveillés remontés par l'agent.
  priv.get<{ Params: { id: string } }>('/api/servers/:id/actions', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(404).send({ error: 'Introuvable' });
    const [srv] = await db.query<{ agent_version: string | null; snapshot: Snapshot | null }>(
      'SELECT agent_version, snapshot FROM servers WHERE id = $1',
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
      if (!versionAtLeast(srv.agent_version, ACTIONS_AGENT_MIN)) {
        return reply.code(400).send({ error: `Agent ${srv.agent_version ?? '?'} : version ${ACTIONS_AGENT_MIN} requise` });
      }
      let target: string | null = null;
      if (kind === 'restart-service') {
        // Seulement un service surveillé par l'agent (Apache, EzGED, MySQL...), jamais un nom libre.
        const names = (Array.isArray(srv.snapshot?.services) ? srv.snapshot.services : []).map((s) => s?.name).filter(Boolean);
        target = String(req.body?.target ?? '');
        if (!names.includes(target)) return reply.code(400).send({ error: 'Service non surveillé sur ce serveur' });
      }
      const [busy] = await db.query(
        `SELECT 1 FROM agent_actions WHERE server_id = $1 AND kind = $2 AND target IS NOT DISTINCT FROM $3 AND status IN ('pending', 'running')`,
        [req.params.id, kind, target],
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
