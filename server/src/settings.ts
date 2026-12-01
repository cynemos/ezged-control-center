import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from './config.js';
import type { Db } from './db.js';

/**
 * Paramètres d'envoi des mails, saisis dans la page Paramètres de la console.
 * Une valeur enregistrée dans la console prime sur le .env ; sans elle, le .env s'applique.
 */
export type SmtpSecurity = 'tls' | 'starttls' | 'none';

export interface MailSettings {
  smtpHost: string;
  smtpPort: number;
  /** tls = SSL/TLS direct (465), starttls = STARTTLS obligatoire (587), none = sans chiffrement imposé. */
  smtpSecurity: SmtpSecurity;
  smtpUser: string;
  smtpPassword: string;
  smtpFrom: string;
  /** Destinataires des notifications d'alerte. */
  alertEmailTo: string;
  /** Bouton « Demande d'intervention » de la page Parc. */
  interventionTo: string;
  interventionCc: string;
}

export const MAIL_KEYS = [
  'smtpHost',
  'smtpPort',
  'smtpSecurity',
  'smtpUser',
  'smtpPassword',
  'smtpFrom',
  'alertEmailTo',
  'interventionTo',
  'interventionCc',
] as const satisfies readonly (keyof MailSettings)[];
type MailKey = (typeof MAIL_KEYS)[number];

const PREFIX = 'mail.';
let stored: Partial<Record<MailKey, string>> = {};

// Mot de passe SMTP chiffré en base, clé dérivée de SESSION_SECRET (changer ce secret oblige à le ressaisir).
function cipherKey(): Buffer {
  return createHash('sha256').update(`ezgedcc-settings:${config.sessionSecret}`).digest();
}
function encrypt(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', cipherKey(), iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function decrypt(stored: string): string {
  try {
    const raw = Buffer.from(stored, 'base64');
    const d = createDecipheriv('aes-256-gcm', cipherKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/** Valeurs du .env, utilisées pour tout paramètre jamais enregistré dans la console. */
function fromEnv(): MailSettings {
  return {
    smtpHost: config.smtpHost,
    smtpPort: config.smtpPort,
    smtpSecurity: config.smtpSecure ? 'tls' : 'starttls',
    smtpUser: config.smtpUser,
    smtpPassword: config.smtpPassword,
    smtpFrom: config.smtpFrom,
    alertEmailTo: config.alertEmailTo,
    interventionTo: config.interventionEmailTo,
    interventionCc: config.interventionEmailCc,
  };
}

/** Charge les paramètres enregistrés (au démarrage et après chaque modification). */
export async function loadSettings(db: Db): Promise<void> {
  const rows = await db.query<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key LIKE $1', [`${PREFIX}%`]);
  const next: Partial<Record<MailKey, string>> = {};
  for (const r of rows) {
    const k = r.key.slice(PREFIX.length) as MailKey;
    if ((MAIL_KEYS as readonly string[]).includes(k)) next[k] = k === 'smtpPassword' ? decrypt(r.value) : r.value;
  }
  stored = next;
}

/** Paramètres en vigueur : console, sinon .env. */
export function mailSettings(): MailSettings {
  const env = fromEnv();
  const s = stored;
  const security = s.smtpSecurity;
  return {
    smtpHost: s.smtpHost ?? env.smtpHost,
    smtpPort: s.smtpPort !== undefined ? Number(s.smtpPort) || env.smtpPort : env.smtpPort,
    smtpSecurity: security === 'tls' || security === 'starttls' || security === 'none' ? security : env.smtpSecurity,
    smtpUser: s.smtpUser ?? env.smtpUser,
    smtpPassword: s.smtpPassword ?? env.smtpPassword,
    smtpFrom: s.smtpFrom ?? env.smtpFrom,
    alertEmailTo: s.alertEmailTo ?? env.alertEmailTo,
    interventionTo: s.interventionTo ?? env.interventionTo,
    interventionCc: s.interventionCc ?? env.interventionCc,
  };
}

/** Origine de chaque paramètre, pour l'affichage : console, .env ou non renseigné. */
export function mailSources(): Record<MailKey, 'console' | 'env' | 'none'> {
  const env = fromEnv() as unknown as Record<MailKey, string | number>;
  const out = {} as Record<MailKey, 'console' | 'env' | 'none'>;
  for (const k of MAIL_KEYS) out[k] = stored[k] !== undefined ? 'console' : env[k] !== '' && env[k] !== undefined ? 'env' : 'none';
  return out;
}

const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

/** Liste d'adresses séparées par virgules, points-virgules ou espaces, remise au format « a@x.fr, b@y.fr ». */
export function cleanEmailList(v: string, field: string): string {
  const list = v
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const bad = list.filter((x) => !EMAIL_RE.test(x));
  if (bad.length) throw new Error(`${field} : adresse invalide (${bad.join(', ')})`);
  return list.join(', ');
}

/** Expéditeur : « adresse » ou « Nom <adresse> ». */
function cleanFrom(v: string): string {
  const t = v.trim();
  if (!t) return '';
  const addr = /<([^>]+)>\s*$/.exec(t)?.[1] ?? t;
  if (!EMAIL_RE.test(addr.trim())) throw new Error(`Expéditeur : adresse invalide (${t})`);
  return t;
}

export interface MailSettingsInput {
  smtpHost?: string;
  smtpPort?: number | string;
  smtpSecurity?: string;
  smtpUser?: string;
  /** Vide ou absent : mot de passe inchangé. */
  smtpPassword?: string;
  clearPassword?: boolean;
  smtpFrom?: string;
  alertEmailTo?: string;
  interventionTo?: string;
  interventionCc?: string;
}

/** Vérifie et enregistre les paramètres. Lève une erreur lisible si une valeur est invalide. */
export async function saveMailSettings(db: Db, b: MailSettingsInput): Promise<void> {
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const values: Partial<Record<MailKey, string>> = {};

  if (b.smtpHost !== undefined) {
    const host = str(b.smtpHost, 255);
    if (host && !/^[A-Za-z0-9.-]+$/.test(host)) throw new Error(`Serveur SMTP : nom invalide (${host})`);
    values.smtpHost = host;
  }
  if (b.smtpPort !== undefined) {
    const port = Number(b.smtpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port SMTP : nombre entre 1 et 65535');
    values.smtpPort = String(port);
  }
  if (b.smtpSecurity !== undefined) {
    if (!['tls', 'starttls', 'none'].includes(b.smtpSecurity)) throw new Error('Sécurité SMTP : valeur inconnue');
    values.smtpSecurity = b.smtpSecurity;
  }
  if (b.smtpUser !== undefined) values.smtpUser = str(b.smtpUser, 255);
  if (b.smtpFrom !== undefined) values.smtpFrom = cleanFrom(str(b.smtpFrom, 255));
  if (b.alertEmailTo !== undefined) values.alertEmailTo = cleanEmailList(str(b.alertEmailTo, 2000), 'Destinataires des alertes');
  if (b.interventionTo !== undefined) values.interventionTo = cleanEmailList(str(b.interventionTo, 2000), "Destinataire de la demande d'intervention");
  if (b.interventionCc !== undefined) values.interventionCc = cleanEmailList(str(b.interventionCc, 2000), "Copies de la demande d'intervention");

  const rows: [string, string][] = Object.entries(values).map(([k, v]) => [PREFIX + k, v as string]);
  if (b.clearPassword) rows.push([`${PREFIX}smtpPassword`, encrypt('')]);
  else if (typeof b.smtpPassword === 'string' && b.smtpPassword !== '') rows.push([`${PREFIX}smtpPassword`, encrypt(b.smtpPassword.slice(0, 500))]);

  for (const [key, value] of rows) {
    await db.query(
      'INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [key, value],
    );
  }
  await loadSettings(db);
}
