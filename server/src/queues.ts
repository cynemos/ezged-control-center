import type { Db } from './db.js';

/**
 * Seuil d'ancienneté des files EzGED (alertes « Files »), en minutes. Une file de traitement
 * (ocr, convd…) se vide en quelques minutes : un fichier qui attend plus d'une heure signale un
 * blocage. Un dossier de dépôt (wait) garde ses fichiers jusqu'à leur traitement par un
 * utilisateur : alerte seulement pour un document oublié. Réglable dans Paramètres.
 */
export const QUEUE_DEFAULT_MINUTES = 60;
const DEFAULT_THRESHOLDS: Record<string, number> = { wait: 30 * 24 * 60 };
const KEY = 'queues.thresholds';
/** Bornes d'un seuil : 5 min à 1 an. */
const MIN_MINUTES = 5;
const MAX_MINUTES = 366 * 24 * 60;

let thresholds: Record<string, number> = { ...DEFAULT_THRESHOLDS };

export async function loadQueueSettings(db: Db): Promise<void> {
  const [row] = await db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [KEY]);
  if (!row) return;
  try {
    thresholds = clean(JSON.parse(row.value));
  } catch {
    thresholds = { ...DEFAULT_THRESHOLDS };
  }
}

/** Seuil en minutes d'une file : réglage propre, sinon 1 h. */
export function queueThresholdMinutes(name: string): number {
  return thresholds[name] ?? QUEUE_DEFAULT_MINUTES;
}

export function queueSettings(): { defaultMinutes: number; thresholds: Record<string, number> } {
  return { defaultMinutes: QUEUE_DEFAULT_MINUTES, thresholds: { ...thresholds } };
}

function clean(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('thresholds : objet { file: minutes } attendu');
  const out: Record<string, number> = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[\w.-]{1,40}$/.test(name)) throw new Error(`Nom de file invalide : ${name.slice(0, 40)}`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < MIN_MINUTES || v > MAX_MINUTES)
      throw new Error(`Seuil de la file ${name} : entre ${MIN_MINUTES} min et 366 j`);
    out[name] = Math.round(v);
  }
  return out;
}

export async function saveQueueSettings(db: Db, input: { thresholds?: unknown }): Promise<void> {
  const next = clean(input.thresholds);
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [KEY, JSON.stringify(next)],
  );
  thresholds = next;
}
