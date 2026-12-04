import { config } from './config.js';
import type { Db } from './db.js';
import { notify } from './notify.js';
import { queueThresholdMinutes } from './queues.js';
import { serviceCause } from './servicecause.js';
import type { Inventory, Snapshot } from './types.js';

export type Severity = 'warning' | 'critical';

export interface Finding {
  rule: string; // clé stable, ex. "disk:C:" ou "service:EzGED"
  severity: Severity;
  message: string;
  /** Cause lue dans les journaux Windows (arrêt d'un service GED). */
  detail?: string | null;
}

// Seuils d'alerte. À ajuster selon le parc.
/** Lignes d'erreur MariaDB qui signalent un risque de perte de données. */
const MARIADB_CRITICAL = /corrupt|failed read|marked as crashed|Assertion failure|Operating system error|Tablespace .* (is )?missing/i;

export const THRESHOLDS = {
  diskWarnPct: 90,
  diskCritPct: 95,
  memWarnPct: 95,
  cpuWarnPct: 90, // moyenne des 5 dernières mesures
  agentSlowMs: 45_000, // collecte anormalement longue (la tâche est coupée à 5 min)
  agentSlowInventoryMs: 180_000, // idem avec l'inventaire horaire (Windows Update lent sur 2008 R2 / 2012)
  processRestartMinutes: 15, // service redémarré récemment
  backupWarnHours: 26,
  backupCritHours: 50,
  // Veeam : souvent planifié du lundi au vendredi, d'où une marge couvrant le week-end (vendredi soir -> lundi soir = 72 h).
  veeamWarnHours: 74,
  veeamCritHours: 98,
  dumpShrinkRatio: 0.5, // dump < 50 % du précédent : tronqué ou base vidée
  diskFullWarnDays: 30, // tendance : disque plein dans moins de 30 j / 7 j
  diskFullCritDays: 7,
  diskHoursWarn: 40_000, // ~4,5 ans sous tension : fin de vie statistique d'un disque dur
  desktopDiskHoursWarn: 20_000, // disque de bureau (non prévu pour le 24 h/24), hors garantie après ~2 ans
  diskTempWarnC: 55,
  ssdWearWarnPct: 80,
  certWarnDays: 15,
  certCritDays: 3,
};

/**
 * Disques de bureau ou d'ordinateur portable, non conçus pour tourner 24 h/24 dans un serveur :
 * Seagate BarraCuda (STxxxDM/LM), WD Blue/Green (EZEX, EZRZ, EZAZ, EZRX, SPZX…), Toshiba P300/DT01/MQ,
 * HGST Travelstar, SSD grand public (Samsung EVO/QVO, Crucial MX/BX, Kingston A400…).
 */
const DESKTOP_DISK =
  /^(ST\d+(DM|LM)\d|(WDC )?WD\d+(EZ|PZ|SP|LP)|TOSHIBA (DT01|HDWD|HDWK|MQ0)|HGST HTS|HTS\d|Samsung SSD \d+ (EVO|QVO)|CT\d+(MX|BX)|KINGSTON (SA400|SUV|SKC))/i;

export function isDesktopDisk(model: string): boolean {
  return DESKTOP_DISK.test(model.trim());
}

/** Services surveillés : une alerte critique s'ils ne tournent pas. */
export const CRITICAL_SERVICES = ['Apache2.4', 'EzGED', 'MySQL'];

/** Règle d'un des trois services sans lesquels la GED n'est plus utilisable (Apache, EzGED, MySQL). */
export function isGedRule(rule: string): boolean {
  return rule.startsWith('service:') && CRITICAL_SERVICES.includes(rule.slice('service:'.length));
}

/** Rappel tant qu'un service GED reste arrêté et que l'alerte n'est pas acquittée. */
export const GED_REMIND_MINUTES = 60;
const GED_IMPACT = "La GED n'est plus utilisable par les utilisateurs.";

function mb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} Mo`;
}

function frDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function duration(minutes: number): string {
  if (minutes < 120) return `${Math.round(minutes)} min`;
  if (minutes < 2880) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} j`;
}

export function evaluate(snap: Snapshot, inv: Inventory | null, recentCpu: number[], diskFullDays: number | null = null): Finding[] {
  const out: Finding[] = [];
  const m = snap.metrics ?? {};

  for (const d of m.disks ?? []) {
    if (d.usedPct >= THRESHOLDS.diskCritPct)
      out.push({ rule: `disk:${d.name}`, severity: 'critical', message: `Disque ${d.name} plein à ${d.usedPct} % (${d.freeGB} Go libres)` });
    else if (d.usedPct >= THRESHOLDS.diskWarnPct)
      out.push({ rule: `disk:${d.name}`, severity: 'warning', message: `Disque ${d.name} plein à ${d.usedPct} % (${d.freeGB} Go libres)` });
  }

  if (typeof m.memUsedPct === 'number' && m.memUsedPct >= THRESHOLDS.memWarnPct)
    out.push({ rule: 'mem', severity: 'warning', message: `Mémoire utilisée à ${m.memUsedPct} %` });

  if (recentCpu.length >= 5) {
    const avg = recentCpu.reduce((a, b) => a + b, 0) / recentCpu.length;
    if (avg >= THRESHOLDS.cpuWarnPct)
      out.push({ rule: 'cpu', severity: 'warning', message: `CPU moyen à ${Math.round(avg)} % sur 5 minutes` });
  }

  for (const s of snap.services ?? []) {
    if (CRITICAL_SERVICES.includes(s.name) && s.status !== 'Running')
      out.push({
        rule: `service:${s.name}`,
        severity: 'critical',
        message: `Service ${s.service ?? s.name} : ${s.status}`,
        detail: serviceCause(s.name, snap.serviceEvents),
      });
  }

  if (snap.http && !snap.http.ok)
    out.push({
      rule: 'http',
      severity: 'critical',
      message: `Serveur EzGED injoignable (${snap.http.url}) : ${snap.http.error ?? `HTTP ${snap.http.status}`}`,
    });

  for (const p of snap.processes ?? []) {
    if (!p.startedAt) continue;
    const min = (Date.now() - new Date(p.startedAt).getTime()) / 60_000;
    // Seulement si la machine tourne depuis plus longtemps : un redémarrage du serveur n'est pas un incident de service.
    const upMin = (m.uptimeHours ?? 0) * 60;
    if (min >= 0 && min < THRESHOLDS.processRestartMinutes && upMin > THRESHOLDS.processRestartMinutes)
      out.push({ rule: `restart:${p.service}`, severity: 'warning', message: `Service ${p.service} redémarré il y a ${duration(min)}` });
  }

  const ag = snap.agent;
  if (ag?.errors?.length)
    out.push({
      rule: 'agent:errors',
      severity: 'warning',
      message: `Agent : collecte en échec (${ag.errors.map((e) => e.name).join(', ')}) – ${ag.errors[0].error}`,
    });
  if (ag?.durationMs && ag.durationMs >= (ag.inventory ? THRESHOLDS.agentSlowInventoryMs : THRESHOLDS.agentSlowMs))
    out.push({ rule: 'agent:slow', severity: 'warning', message: `Agent : collecte lente (${Math.round(ag.durationMs / 1000)} s)` });

  for (const h of snap.apache ?? []) {
    if (!h.ok)
      out.push({
        rule: `apache:${h.url}`,
        severity: 'critical',
        message: `Accès web Apache en échec (${h.url}) : ${h.error ?? `HTTP ${h.status}`}`,
      });
  }

  if (snap.web && !snap.web.ok)
    out.push({
      rule: 'web',
      severity: 'critical',
      message: `Page EzGED inaccessible (${snap.web.url}) : ${snap.web.error ?? `HTTP ${snap.web.status}`}`,
    });

  if (snap.backup) {
    const age = snap.backup.ageHours;
    if (age === null || age === undefined)
      out.push({ rule: 'backup', severity: 'critical', message: `Aucune sauvegarde trouvée dans ${snap.backup.dir}` });
    else if (age >= THRESHOLDS.backupCritHours)
      out.push({ rule: 'backup', severity: 'critical', message: `Dernière sauvegarde il y a ${Math.round(age)} h` });
    else if (age >= THRESHOLDS.backupWarnHours)
      out.push({ rule: 'backup', severity: 'warning', message: `Dernière sauvegarde il y a ${Math.round(age)} h` });
  }

  const v = snap.veeam;
  if (v) {
    if (v.service !== 'Running')
      out.push({ rule: 'veeam:service', severity: 'critical', message: `Service Veeam Agent : ${v.service}` });
    if (v.lastResult === 'Failed')
      out.push({ rule: 'veeam:result', severity: 'critical', message: `Sauvegarde Veeam${v.job ? ` « ${v.job} »` : ''} en échec${v.details ? ` : ${v.details}` : ''}` });
    else if (v.lastResult === 'Warning')
      out.push({ rule: 'veeam:result', severity: 'warning', message: `Sauvegarde Veeam${v.job ? ` « ${v.job} »` : ''} terminée avec avertissement${v.details ? ` : ${v.details}` : ''}` });
    const age = v.okAgeHours;
    if (age === null || age === undefined)
      out.push({ rule: 'veeam:age', severity: 'warning', message: 'Veeam installé mais aucune sauvegarde réussie dans le journal' });
    else if (age >= THRESHOLDS.veeamCritHours)
      out.push({ rule: 'veeam:age', severity: 'critical', message: `Dernière sauvegarde Veeam réussie il y a ${duration(age * 60)}` });
    else if (age >= THRESHOLDS.veeamWarnHours)
      out.push({ rule: 'veeam:age', severity: 'warning', message: `Dernière sauvegarde Veeam réussie il y a ${duration(age * 60)}` });
  }

  const b = snap.backup;
  if (b?.sizeBytes && b.prevSizeBytes && b.prevSizeBytes > 1_000_000 && b.sizeBytes < b.prevSizeBytes * THRESHOLDS.dumpShrinkRatio)
    out.push({
      rule: 'backup:size',
      severity: 'warning',
      message: `Dump ${b.lastFile ?? ''} anormalement petit : ${mb(b.sizeBytes)} contre ${mb(b.prevSizeBytes)} pour le précédent`,
    });

  if (b?.integrity?.ok === false)
    out.push({ rule: 'backup:integrity', severity: 'critical', message: `Dump ${b.lastFile ?? ''} inutilisable : ${b.integrity.detail}`.slice(0, 300) });

  if (diskFullDays !== null && diskFullDays < THRESHOLDS.diskFullWarnDays)
    out.push({
      rule: 'diskfull',
      severity: diskFullDays < THRESHOLDS.diskFullCritDays ? 'critical' : 'warning',
      message: `Au rythme des 7 derniers jours, disque plein dans ${Math.max(0, Math.round(diskFullDays))} j`,
    });

  const ev = snap.events;
  if (ev) {
    if (ev.bugchecks > 0)
      out.push({ rule: 'event:bugcheck', severity: 'critical', message: `Écran bleu (BugCheck) : ${ev.bugchecks} sur ${ev.hours} h` });
    if (ev.shutdowns > 0)
      out.push({ rule: 'event:shutdown', severity: 'warning', message: `Arrêt inattendu du serveur : ${ev.shutdowns} sur ${ev.hours} h` });
    if (ev.disks?.length) {
      // Par disque, sur 30 jours. Critique dès qu'un bloc défectueux est signalé (Disk 7), même si
      // SMART annonce encore « Healthy », ou s'il y a d'autres erreurs d'E/S dans les dernières 24 h ;
      // avertissement sinon (erreurs d'E/S plus anciennes).
      for (const d of ev.disks) {
        if (d.count <= 0) continue;
        const what = d.badBlocks > 0 ? `${d.badBlocks} bloc(s) défectueux` : `${d.count} erreur(s) d'E/S`;
        const since = d.firstAt ? ` depuis le ${frDate(d.firstAt)}` : '';
        const last = d.lastAt ? `, dernière le ${frDate(d.lastAt)}` : '';
        const absent = d.present === false ? ' (disque absent actuellement : USB ou sauvegarde ?)' : '';
        out.push({
          rule: `event:disk:${d.disk}`,
          severity: d.badBlocks > 0 || d.count24h > 0 ? 'critical' : 'warning',
          message: `Disque ${d.disk} : ${what} sur 30 j${since}${last}${absent}`.slice(0, 300),
        });
      }
    } else if (ev.diskErrors > 0)
      out.push({ rule: 'event:disk', severity: 'critical', message: `Erreurs disque dans le journal Système : ${ev.diskErrors} sur ${ev.hours} h` });
    if (ev.ntfsErrors > 0)
      out.push({ rule: 'event:ntfs', severity: 'warning', message: `Erreurs NTFS (système de fichiers) : ${ev.ntfsErrors} sur ${ev.hours} h` });
  }

  for (const d of snap.disksHealth ?? []) {
    // Vieillissement : heures sous tension, modèle de bureau, température, usure SSD. Avertissement
    // seulement : de quoi planifier un remplacement avant la panne.
    if (!/usb/i.test(d.busType ?? '')) {
      const key = d.serial || (d.index ?? d.model);
      const label = `Disque ${d.model} (${d.sizeGB} Go${d.serial ? `, n° ${d.serial}` : ''})`;
      const desktop = isDesktopDisk(d.model);
      const h = d.powerOnHours ?? null;
      const old = h !== null && (h >= THRESHOLDS.diskHoursWarn || (desktop && h >= THRESHOLDS.desktopDiskHoursWarn));
      if (old)
        out.push({
          rule: `smart:age:${key}`,
          severity: 'warning',
          message: `${label} : ${h.toLocaleString('fr-FR')} h sous tension (${(h / 8766).toFixed(1).replace('.', ',')} ans)${desktop ? ', modèle de bureau non prévu pour un serveur' : ''} : remplacement à prévoir`,
        });
      if (d.temperatureC && d.temperatureC >= THRESHOLDS.diskTempWarnC)
        out.push({ rule: `smart:temp:${key}`, severity: 'warning', message: `${label} : ${d.temperatureC} °C (ventilation ?)` });
      if (d.wear !== null && d.wear !== undefined && d.wear >= THRESHOLDS.ssdWearWarnPct)
        out.push({ rule: `smart:wear:${key}`, severity: d.wear >= 95 ? 'critical' : 'warning', message: `${label} : SSD usé à ${d.wear} %` });
    }

    const bad = d.predictFailure === true || /unhealthy/i.test(d.health ?? '');
    const warn = /warning/i.test(d.health ?? '') || Boolean(d.status && !/^ok$/i.test(d.status));
    if (bad || warn)
      out.push({
        rule: `smart:${d.model}`,
        severity: bad ? 'critical' : 'warning',
        message: `Disque ${d.model} (${d.sizeGB} Go) : ${d.predictFailure ? 'panne prédite par SMART' : `état ${d.health ?? d.status}`}`,
      });
  }

  // Redémarrage mensuel : la tâche a tourné mais n'a pas redémarré le serveur (dump en cours, service bloqué).
  const rb = snap.rebootSchedule;
  if (rb?.lastRunAt && rb.lastResult !== null && ![0, 267009, 267011].includes(rb.lastResult) && Date.now() - Date.parse(rb.lastRunAt) < 7 * 86_400_000)
    out.push({
      rule: 'reboot:failed',
      severity: 'warning',
      message: `Redémarrage mensuel du ${frDate(rb.lastRunAt)} non effectué (code ${rb.lastResult})${rb.lastLog ? ` – ${rb.lastLog}` : ''}`.slice(0, 300),
    });

  const raid = snap.raid;
  if (raid) {
    for (const c of raid.controllers ?? [])
      if (c.status && !/^ok$/i.test(c.status))
        out.push({ rule: `raid:ctrl:${c.name}`, severity: 'critical', message: `Contrôleur RAID ${c.name} : état ${c.status}` });
    for (const v of raid.virtualDisks ?? []) {
      if (/^healthy$/i.test(v.health)) continue;
      out.push({
        rule: `raid:vdisk:${v.name}`,
        severity: /unhealthy/i.test(v.health) ? 'critical' : 'warning',
        message: `Volume ${v.name} (${v.resiliency}) : ${v.health}${v.operational ? `, ${v.operational}` : ''} (disque sorti de la grappe ?)`,
      });
    }
    if (raid.errors7d > 0)
      out.push({
        rule: 'raid:events',
        severity: raid.errors24h > 0 ? 'critical' : 'warning',
        message: `Pilote RAID : ${raid.errors7d} erreur(s) sur 7 j${raid.errors24h ? `, dont ${raid.errors24h} en 24 h` : ''}${raid.lastAt ? `, dernière le ${frDate(raid.lastAt)}` : ''}${raid.lastSource ? ` (${raid.lastSource})` : ''}${raid.lastMessage ? ` – ${raid.lastMessage}` : ''}`.slice(0, 300),
      });
  }

  const dbLog = snap.logs?.mariadb;
  if (dbLog && dbLog.errors > 0) {
    // Corruption InnoDB, lecture disque en échec, table plantée : risque de perte de données
    // et de dump incomplet, donc critique. Les anciens agents n'envoient que la dernière ligne.
    const critLine = dbLog.criticalLast ?? (MARIADB_CRITICAL.test(dbLog.last ?? '') ? dbLog.last : null);
    if (critLine) {
      const grave = dbLog.critical ? `, dont ${dbLog.critical} grave(s)` : '';
      out.push({
        rule: 'log:mariadb',
        severity: 'critical',
        message: `MariaDB : ${dbLog.errors} erreur(s) en 24 h${grave} (corruption ou lecture disque) – ${critLine}`.slice(0, 300),
      });
    }
    else
      out.push({ rule: 'log:mariadb', severity: 'warning', message: `MariaDB : ${dbLog.errors} erreur(s) en 24 h – ${dbLog.last ?? ''}`.slice(0, 300) });
  }

  // Seuil par file (Paramètres) : 1 h pour une file de traitement, 30 j pour le dossier de dépôt wait.
  for (const [name, q] of Object.entries(snap.queues ?? {})) {
    if (q.oldestMin !== null && q.oldestMin >= queueThresholdMinutes(name))
      out.push({
        rule: `queue:${name}`,
        severity: 'warning',
        message: `File ${name} : ${q.count} fichier(s), le plus ancien attend depuis ${duration(q.oldestMin)}`,
      });
  }

  if (snap.db && !snap.db.ok)
    out.push({ rule: 'db', severity: 'critical', message: `Connexion MariaDB impossible : ${snap.db.error ?? 'erreur inconnue'}` });

  for (const c of inv?.certificates ?? []) {
    if (c.daysLeft <= THRESHOLDS.certCritDays)
      out.push({ rule: `cert:${c.file}`, severity: 'critical', message: `Certificat ${c.subject} expire dans ${c.daysLeft} j` });
    else if (c.daysLeft <= THRESHOLDS.certWarnDays)
      out.push({ rule: `cert:${c.file}`, severity: 'warning', message: `Certificat ${c.subject} expire dans ${c.daysLeft} j` });
  }

  return out;
}

interface OpenAlert {
  id: number;
  rule: string;
  severity: Severity;
  message: string;
  detail: string | null;
}

type Log = (msg: string) => void;

async function serverLabel(db: Db, serverId: string): Promise<string> {
  const [row] = await db.query<{ label: string }>(
    `SELECT COALESCE(c.name || ' / ', '') || COALESCE(s.display_name, s.hostname) AS label
       FROM servers s LEFT JOIN clients c ON c.id = s.client_id WHERE s.id = $1`,
    [serverId],
  );
  return row?.label ?? serverId;
}

/**
 * Synchronise les alertes ouvertes d'un serveur avec les constats.
 * scope = 'report' : toutes les règles sauf "offline" sont gérées, et "offline" est fermée (le serveur a parlé).
 * scope = 'offline' : seule la règle "offline" est ouverte.
 */
export async function syncAlerts(
  db: Db,
  serverId: string,
  findings: Finding[],
  scope: 'report' | 'offline',
  log: Log,
  frozen: (rule: string) => boolean = () => false,
) {
  const open = await db.query<OpenAlert>(
    'SELECT id, rule, severity, message, detail FROM alerts WHERE server_id = $1 AND closed_at IS NULL',
    [serverId],
  );
  const openByRule = new Map(open.map((a) => [a.rule, a]));
  const label = await serverLabel(db, serverId);

  for (const f of findings) {
    if (frozen(f.rule)) continue;
    const existing = openByRule.get(f.rule);
    if (!existing) {
      await db.query(
        'INSERT INTO alerts (server_id, rule, severity, message, detail) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [serverId, f.rule, f.severity, f.message, f.detail ?? null],
      );
      if (isGedRule(f.rule))
        void notify(
          `[EzGed ControlCenter] GED HORS SERVICE – ${label}`,
          `${f.message}\n${GED_IMPACT}${f.detail ? `\nCause (journaux Windows) :\n${f.detail}` : ''}`,
          log,
        );
      else void notify(`[EzGed ControlCenter] ${f.severity === 'critical' ? 'CRITIQUE' : 'Alerte'} – ${label}`, f.message, log);
    } else if (existing.severity !== f.severity || existing.message !== f.message || (f.detail && f.detail !== existing.detail)) {
      // Cause gardée si le rapport n'en apporte pas (journaux en cache, événement sorti des 24 h).
      await db.query('UPDATE alerts SET severity = $2, message = $3, detail = COALESCE($4, detail) WHERE id = $1', [
        existing.id,
        f.severity,
        f.message,
        f.detail ?? null,
      ]);
      if (existing.severity === 'warning' && f.severity === 'critical')
        void notify(`[EzGed ControlCenter] CRITIQUE – ${label}`, f.message, log);
    }
  }

  if (scope === 'report') {
    const active = new Set(findings.map((f) => f.rule));
    for (const a of open) {
      if (!active.has(a.rule) && !frozen(a.rule)) {
        await db.query('UPDATE alerts SET closed_at = now() WHERE id = $1', [a.id]);
        void notify(`[EzGed ControlCenter] ${isGedRule(a.rule) ? 'GED rétablie' : 'Résolu'} – ${label}`, a.message, log);
      }
    }
  }
}

/** Ouvre une alerte "offline" pour chaque serveur muet depuis plus de OFFLINE_MINUTES. */
export async function checkOffline(db: Db, log: Log) {
  const rows = await db.query<{ id: string; last_seen: Date; snapshot: Snapshot | null }>(
    `SELECT id, last_seen, snapshot FROM servers
      WHERE last_seen IS NOT NULL AND last_seen < now() - ($1 || ' minutes')::interval`,
    [String(config.offlineMinutes)],
  );
  for (const r of rows) {
    // Redémarrage mensuel en cours : silence attendu, l'alerte attend la fin de la fenêtre.
    if (inRebootWindow(r.snapshot)) continue;
    const minutes = Math.round((Date.now() - new Date(r.last_seen).getTime()) / 60_000);
    await syncAlerts(
      db,
      r.id,
      [{ rule: 'offline', severity: 'critical', message: `Aucun rapport de l'agent depuis ${minutes} min` }],
      'offline',
      log,
    );
  }
}

const GED_RULES = CRITICAL_SERVICES.map((n) => `service:${n}`);

export interface Outage {
  id: string;
  name: string;
  client: string | null;
  since: string;
  lastSeen: string | null;
  online: boolean;
  acked: boolean;
  services: { alertId: number; name: string; message: string; detail: string | null; since: string }[];
}

/** Serveurs dont au moins un des trois services GED est arrêté (alerte ouverte), le plus ancien en premier. */
export async function gedOutages(db: Db): Promise<Outage[]> {
  const rows = await db.query<{
    id: number;
    server_id: string;
    name: string;
    client: string | null;
    last_seen: Date | null;
    rule: string;
    message: string;
    detail: string | null;
    opened_at: Date;
    acked: boolean;
  }>(
    `SELECT a.id, a.server_id, COALESCE(s.display_name, s.hostname) AS name, c.name AS client, s.last_seen,
            a.rule, a.message, a.detail, a.opened_at, a.acked
       FROM alerts a JOIN servers s ON s.id = a.server_id LEFT JOIN clients c ON c.id = s.client_id
      WHERE a.closed_at IS NULL AND a.rule = ANY($1::text[])
      ORDER BY a.opened_at`,
    [GED_RULES],
  );
  const by = new Map<string, Outage>();
  for (const r of rows) {
    const since = new Date(r.opened_at).toISOString();
    let o = by.get(r.server_id);
    if (!o) {
      const lastSeen = r.last_seen ? new Date(r.last_seen).toISOString() : null;
      o = {
        id: r.server_id,
        name: r.name,
        client: r.client,
        since,
        lastSeen,
        online: Boolean(lastSeen && Date.now() - new Date(lastSeen).getTime() < config.offlineMinutes * 60_000),
        acked: true,
        services: [],
      };
      by.set(r.server_id, o);
    }
    o.services.push({ alertId: r.id, name: r.rule.slice('service:'.length), message: r.message, detail: r.detail, since });
    o.acked &&= r.acked;
  }
  return [...by.values()];
}

/**
 * Fenêtre de maintenance du redémarrage mensuel : de 5 min avant l'heure prévue à 30 min après, ou
 * 30 min après le dernier lancement de la tâche (le prochain passage est alors déjà le mois suivant).
 * Pendant la fenêtre, les arrêts attendus (agent muet, services, web, base) n'ouvrent pas d'alerte.
 * Après, ils sont signalés normalement : un serveur ou un service qui n'est pas revenu passe en critique.
 */
export const REBOOT_WINDOW_BEFORE_MIN = 5;
export const REBOOT_WINDOW_AFTER_MIN = 30;
export function inRebootWindow(snap: Snapshot | null | undefined, now = Date.now()): boolean {
  const r = snap?.rebootSchedule;
  if (!r) return false;
  const next = r.nextRunAt ? Date.parse(r.nextRunAt) : NaN;
  const last = r.lastRunAt ? Date.parse(r.lastRunAt) : NaN;
  if (!Number.isNaN(next) && now >= next - REBOOT_WINDOW_BEFORE_MIN * 60_000 && now <= next + REBOOT_WINDOW_AFTER_MIN * 60_000) return true;
  return !Number.isNaN(last) && now >= last && now <= last + REBOOT_WINDOW_AFTER_MIN * 60_000;
}

/** Règles gelées pendant la fenêtre de maintenance : ni ouvertes, ni fermées. */
const MAINTENANCE_PREFIXES = ['offline', 'service:', 'restart:', 'http', 'web', 'apache:', 'db', 'agent:', 'queue:', 'log:apache'];
export function isMaintenanceRule(rule: string): boolean {
  return MAINTENANCE_PREFIXES.some((p) => rule.startsWith(p));
}

/** Alertes matérielles critiques affichées en orange dans le bandeau : disque (journal Windows, SMART), RAID, corruption MariaDB. */
export function isHardwareRiskRule(rule: string): boolean {
  return rule.startsWith('event:disk') || rule.startsWith('smart:') || rule.startsWith('raid:') || rule === 'log:mariadb';
}

/** Même filtre que isHardwareRiskRule, en SQL (alias a = alerts). */
export const HARDWARE_RISK_SQL = "(a.rule LIKE 'event:disk%' OR a.rule LIKE 'smart:%' OR a.rule LIKE 'raid:%' OR a.rule = 'log:mariadb')";

export interface HardwareRisk {
  id: string;
  name: string;
  client: string | null;
  alerts: { alertId: number; rule: string; message: string; since: string }[];
}

/** Alertes matérielles critiques ouvertes et non masquées (acquittées), regroupées par serveur. */
export async function hardwareRisks(db: Db): Promise<HardwareRisk[]> {
  const rows = await db.query<{
    id: number;
    server_id: string;
    name: string;
    client: string | null;
    rule: string;
    message: string;
    opened_at: Date;
  }>(
    `SELECT a.id, a.server_id, COALESCE(s.display_name, s.hostname) AS name, c.name AS client,
            a.rule, a.message, a.opened_at
       FROM alerts a JOIN servers s ON s.id = a.server_id LEFT JOIN clients c ON c.id = s.client_id
      WHERE a.closed_at IS NULL AND a.severity = 'critical' AND NOT a.acked
        AND ${HARDWARE_RISK_SQL}
      ORDER BY a.opened_at`,
  );
  const by = new Map<string, HardwareRisk>();
  for (const r of rows) {
    if (!isHardwareRiskRule(r.rule)) continue;
    let h = by.get(r.server_id);
    if (!h) by.set(r.server_id, (h = { id: r.server_id, name: r.name, client: r.client, alerts: [] }));
    h.alerts.push({ alertId: r.id, rule: r.rule, message: r.message, since: new Date(r.opened_at).toISOString() });
  }
  return [...by.values()];
}

/** Rappel horaire des services GED toujours arrêtés, tant que l'alerte n'est pas acquittée. */
export async function remindGedOutages(db: Db, log: Log) {
  const due = await db.query<OpenAlert & { server_id: string; opened_at: Date }>(
    `UPDATE alerts SET reminded_at = now()
      WHERE closed_at IS NULL AND NOT acked AND rule = ANY($1::text[])
        AND COALESCE(reminded_at, opened_at) < now() - ($2 || ' minutes')::interval
      RETURNING id, server_id, rule, severity, message, detail, opened_at`,
    [GED_RULES, String(GED_REMIND_MINUTES)],
  );
  for (const a of due) {
    const label = await serverLabel(db, a.server_id);
    const min = (Date.now() - new Date(a.opened_at).getTime()) / 60_000;
    void notify(
      `[EzGed ControlCenter] RAPPEL GED HORS SERVICE depuis ${duration(min)} – ${label}`,
      `${a.message}\n${GED_IMPACT}${a.detail ? `\nCause (journaux Windows) :\n${a.detail}` : ''}\nAcquitter l'alerte dans la console arrête les rappels.`,
      log,
    );
  }
}

/** Alertes ouvertes autour d'un arrêt de service GED, qui en donnent souvent la cause. */
const CONTEXT_RULES = ['offline', 'event:shutdown', 'event:bugcheck', 'event:disk', 'event:ntfs', 'diskfull', 'db', 'log:mariadb', 'mem'];

export interface OutageEvent {
  id: number;
  serverId: string;
  server: string;
  client: string | null;
  service: string;
  state: string;
  openedAt: string;
  closedAt: string | null;
  minutes: number;
  acked: boolean;
  context: string[];
  detail: string | null;
}

/** Historique des arrêts d'Apache, EzGED ou MySQL sur la période, le plus récent en premier. */
export async function gedOutageHistory(db: Db, days: number): Promise<OutageEvent[]> {
  const rows = await db.query<{
    id: number;
    server_id: string;
    server: string;
    client: string | null;
    rule: string;
    message: string;
    detail: string | null;
    opened_at: Date;
    closed_at: Date | null;
    acked: boolean;
    context: string[] | null;
  }>(
    `SELECT a.id, a.server_id, COALESCE(s.display_name, s.hostname) AS server, c.name AS client,
            a.rule, a.message, a.detail, a.opened_at, a.closed_at, a.acked,
            (SELECT array_agg(DISTINCT x.message) FROM alerts x
              WHERE x.server_id = a.server_id AND x.id <> a.id
                AND (x.rule = ANY($3::text[]) OR x.rule LIKE 'disk:%')
                AND x.opened_at BETWEEN a.opened_at - interval '30 minutes' AND a.opened_at + interval '10 minutes') AS context
       FROM alerts a JOIN servers s ON s.id = a.server_id LEFT JOIN clients c ON c.id = s.client_id
      WHERE a.rule = ANY($1::text[]) AND COALESCE(a.closed_at, now()) > now() - ($2 || ' days')::interval
      ORDER BY a.opened_at DESC
      LIMIT 2000`,
    [GED_RULES, String(days), CONTEXT_RULES],
  );
  return rows.map((r) => {
    const opened = new Date(r.opened_at);
    const closed = r.closed_at ? new Date(r.closed_at) : null;
    return {
      id: r.id,
      serverId: r.server_id,
      server: r.server,
      client: r.client,
      service: r.rule.slice('service:'.length),
      state: r.message.replace(/^.*?:\s*/, ''),
      openedAt: opened.toISOString(),
      closedAt: closed?.toISOString() ?? null,
      minutes: Math.max(0, Math.round(((closed ?? new Date()).getTime() - opened.getTime()) / 60_000)),
      acked: r.acked,
      context: r.context ?? [],
      detail: r.detail,
    };
  });
}
