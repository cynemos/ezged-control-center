import { mkdirSync } from 'node:fs';
import pg from 'pg';
import { config } from './config.js';

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS clients (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS servers (
  id            UUID PRIMARY KEY,
  hostname      TEXT NOT NULL,
  display_name  TEXT,
  client_id     INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  rustdesk_id   TEXT,
  notes         TEXT,
  enrolled_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen     TIMESTAMPTZ,
  last_ip       TEXT,
  agent_version TEXT,
  snapshot      JSONB,
  inventory     JSONB,
  inventory_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS metrics (
  server_id   UUID NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
  cpu         REAL,
  mem         REAL,
  disk_max    REAL,
  http_ms     INTEGER,
  queue_total INTEGER
);
CREATE INDEX IF NOT EXISTS metrics_server_ts ON metrics (server_id, ts);

CREATE TABLE IF NOT EXISTS alerts (
  id         SERIAL PRIMARY KEY,
  server_id  UUID NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  rule       TEXT NOT NULL,
  severity   TEXT NOT NULL,
  message    TEXT NOT NULL,
  opened_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at  TIMESTAMPTZ,
  acked      BOOLEAN NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open ON alerts (server_id, rule) WHERE closed_at IS NULL;
-- Dernier rappel envoyé pour une alerte « GED hors service » restée ouverte.
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
-- Cause lue dans les journaux Windows (arrêt d'un service GED), conservée avec l'alerte pour l'historique.
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS detail TEXT;

CREATE TABLE IF NOT EXISTS version_history (
  id          SERIAL PRIMARY KEY,
  server_id   UUID NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  component   TEXT NOT NULL,
  old_version TEXT,
  new_version TEXT,
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Identifiant Windows de la machine (MachineGuid) : un réenrôlement réutilise la même fiche.
ALTER TABLE servers ADD COLUMN IF NOT EXISTS machine_id TEXT;
-- Jours avant disque plein (tendance de disk_max sur 7 jours), recalculé au plus tous les quarts d'heure.
ALTER TABLE servers ADD COLUMN IF NOT EXISTS disk_full_days REAL;
CREATE UNIQUE INDEX IF NOT EXISTS servers_machine_id ON servers (machine_id) WHERE machine_id IS NOT NULL;

-- Jetons de déploiement (script TeamViewer, GPO...) : durée et nombre d'installations limités, révocables.
CREATE TABLE IF NOT EXISTS deploy_tokens (
  id          UUID PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  max_uses    INTEGER NOT NULL,
  uses        INTEGER NOT NULL DEFAULT 0,
  revoked_at  TIMESTAMPTZ
);
-- Jeton de déploiement ayant servi à enregistrer le serveur (traçabilité).
ALTER TABLE servers ADD COLUMN IF NOT EXISTS deploy_token_id UUID;
-- Appareils TeamViewer écartés de la liste « Agents à déployer » (pas un serveur EzGED...).
CREATE TABLE IF NOT EXISTS tv_ignored (
  tv_id       TEXT PRIMARY KEY,
  alias       TEXT,
  ignored_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Origine du nom affiché : 'tv' (suit le nom TeamViewer), 'manual' (saisi dans la console, jamais
-- écrasé), NULL (inconnue, tranchée à la synchronisation suivante).
ALTER TABLE servers ADD COLUMN IF NOT EXISTS name_source TEXT;
-- Listes TeamViewer où l'appareil a été vu (« devices,managed »), et depuis quand il n'y est plus :
-- la fiche est supprimée quand l'appareil a disparu de TeamViewer depuis une heure.
ALTER TABLE servers ADD COLUMN IF NOT EXISTS tv_sources TEXT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS tv_missing_since TIMESTAMPTZ;
-- Certificat SSL commun déposé dans la console ; clé privée chiffrée (AES-GCM, dérivée de SESSION_SECRET),
-- effaçable une fois le parc à jour.
CREATE TABLE IF NOT EXISTS ssl_bundles (
  id          UUID PRIMARY KEY,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cn          TEXT NOT NULL,
  subject     TEXT NOT NULL,
  sans        TEXT NOT NULL,
  issuer      TEXT NOT NULL,
  not_before  TIMESTAMPTZ NOT NULL,
  not_after   TIMESTAMPTZ NOT NULL,
  thumbprint  TEXT NOT NULL,
  cert_pem    TEXT NOT NULL,
  chain_pem   TEXT NOT NULL,
  key_enc     TEXT
);
-- Remplacement du certificat par serveur : pending (demandé), running (fichiers remis à l'agent),
-- ok, failed.
CREATE TABLE IF NOT EXISTS ssl_jobs (
  bundle_id    UUID NOT NULL REFERENCES ssl_bundles(id) ON DELETE CASCADE,
  server_id    UUID NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  message      TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bundle_id, server_id)
);

-- Actions à distance exécutées par l'agent (liste fermée : redémarrage d'un service surveillé,
-- resynchronisation de l'heure). source : 'console' (demandée depuis la fiche) ou 'auto' (redémarrage
-- automatique d'un service arrêté). status : pending, running (remise à l'agent), ok, failed.
CREATE TABLE IF NOT EXISTS agent_actions (
  id           UUID PRIMARY KEY,
  server_id    UUID NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  target       TEXT,
  source       TEXT NOT NULL DEFAULT 'console',
  requested_by TEXT,
  status       TEXT NOT NULL,
  message      TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_actions_server ON agent_actions (server_id, requested_at);

-- Paramètres modifiables depuis la console (page Paramètres) ; priment sur le .env.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export async function openDb(): Promise<Db> {
  let db: Db;
  if (config.databaseUrl) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    db = {
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      exec: async (sql) => {
        await pool.query(sql);
      },
      close: () => pool.end(),
    };
  } else {
    mkdirSync(config.pgliteDir, { recursive: true });
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite(config.pgliteDir);
    db = {
      query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any[],
      exec: async (sql) => {
        await lite.exec(sql);
      },
      close: () => lite.close(),
    };
  }
  await db.exec(SCHEMA);
  return db;
}
