import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';

/**
 * Actions à distance exécutées par l'agent. Liste fermée, sans script libre : une console compromise
 * ne peut rien faire d'autre sur les serveurs que redémarrer un service surveillé, resynchroniser l'heure,
 * nettoyer les vieux fichiers ou planifier le redémarrage mensuel (créneau seulement, script fixé par l'agent).
 */
export const ACTIONS_AGENT_MIN = '0.4.9';
export const ACTION_KINDS = {
  'restart-service': 'Redémarrage du service',
  'time-resync': "Resynchronisation de l'heure",
  cleanup: 'Nettoyage des vieux fichiers',
  'reboot-schedule': 'Planification du redémarrage mensuel',
  'reboot-unschedule': 'Suppression du redémarrage mensuel',
} as const;
export type ActionKind = keyof typeof ACTION_KINDS;
/** Version d'agent requise par action (le nettoyage est arrivé après les deux autres). */
export const KIND_AGENT_MIN: Record<ActionKind, string> = {
  'restart-service': ACTIONS_AGENT_MIN,
  'time-resync': ACTIONS_AGENT_MIN,
  cleanup: '0.4.11',
  'reboot-schedule': '0.4.17',
  'reboot-unschedule': '0.4.17',
};

/** Créneau du redémarrage mensuel : semaine du mois, jour, heure. L'agent revérifie le même format. */
export const REBOOT_SPEC_RE = /^(FIRST|SECOND|THIRD|FOURTH|LAST) (MON|TUE|WED|THU|FRI|SAT|SUN) (([01]\d|2[0-3]):[0-5]\d)$/;
/** Catégories du nettoyage, dans l'ordre d'affichage. L'agent vérifie la même liste. */
export const CLEANUP_SETS = {
  dumps: 'Dumps MariaDB',
  apacheLogs: 'Journaux Apache',
  ezgedLogs: 'Journaux EzGED',
  temp: 'Fichiers temporaires Windows',
  queues: 'Files de traitement EzGED',
} as const;
export type CleanupKey = keyof typeof CLEANUP_SETS;
/** Action remise à l'agent sans résultat au bout de ce délai : comptée en échec (agent interrompu). */
export const ACTION_STALE_MIN = 10;

export function isActionKind(v: unknown): v is ActionKind {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(ACTION_KINDS, v);
}

// Redémarrage automatique des services surveillés arrêtés (page Paramètres) : désactivé par défaut.
const AUTO_RESTART_KEY = 'actions.autoRestart';
let autoRestart = false;

export async function loadActionSettings(db: Db): Promise<void> {
  const [row] = await db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [AUTO_RESTART_KEY]);
  autoRestart = row?.value === '1';
}

export function actionSettings(): { autoRestart: boolean } {
  return { autoRestart };
}

export async function saveActionSettings(db: Db, input: { autoRestart?: unknown }): Promise<void> {
  if (typeof input.autoRestart !== 'boolean') throw new Error('autoRestart : booléen attendu');
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [AUTO_RESTART_KEY, input.autoRestart ? '1' : '0'],
  );
  autoRestart = input.autoRestart;
}

/** Actions en attente remises à l'agent (passées en « running »), après clôture des remises restées sans résultat. */
export async function takePendingActions(db: Db, serverId: string): Promise<{ id: string; kind: ActionKind; target: string | null }[]> {
  await db.query(
    `UPDATE agent_actions SET status = 'failed', updated_at = now(), message = 'Pas de résultat de l''agent'
      WHERE server_id = $1 AND status = 'running' AND updated_at < now() - make_interval(mins => $2)`,
    [serverId, ACTION_STALE_MIN],
  );
  const rows = await db.query<{ id: string; kind: ActionKind; target: string | null }>(
    `UPDATE agent_actions SET status = 'running', updated_at = now()
      WHERE id IN (SELECT id FROM agent_actions WHERE server_id = $1 AND status = 'pending' ORDER BY requested_at LIMIT 3)
      RETURNING id, kind, target`,
    [serverId],
  );
  return rows;
}

/** Redémarrages automatiques faits par l'agent depuis son rapport précédent, enregistrés dans l'historique. */
export async function recordAutoActions(db: Db, serverId: string, raw: unknown): Promise<number> {
  if (!Array.isArray(raw)) return 0;
  let n = 0;
  for (const a of raw.slice(0, 10)) {
    if (!a || typeof a !== 'object') continue;
    const { kind, target, ok, message, at } = a as Record<string, unknown>;
    if (!isActionKind(kind)) continue;
    const when = typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(at) : new Date();
    await db.query(
      `INSERT INTO agent_actions (id, server_id, kind, target, source, status, message, requested_at, updated_at)
       VALUES ($1, $2, $3, $4, 'auto', $5, $6, $7, $7)`,
      [randomUUID(), serverId, kind, typeof target === 'string' ? target.slice(0, 100) : null, ok === true ? 'ok' : 'failed', String(message ?? '').slice(0, 1000) || null, when],
    );
    n++;
  }
  return n;
}
