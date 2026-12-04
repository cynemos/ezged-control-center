// Format du rapport envoyé par l'agent PowerShell (voir agent/ezged-cc-agent.ps1).
// Tous les champs sont optionnels : un agent plus ancien ou un serveur atypique peut en omettre.

export interface DiskInfo {
  name: string;
  sizeGB: number;
  freeGB: number;
  usedPct: number;
}

export interface ServiceInfo {
  name: string;
  status: string; // Running, Stopped, NotFound...
  startType?: string;
  /** Nom réel du service quand il diffère du nom logique (Apache2.2 d'EzGED 3.x remonté en Apache2.4, agent 0.4.6). */
  service?: string;
}

export interface QueueInfo {
  count: number;
  oldestMin: number | null;
}

export interface HttpCheck {
  url: string;
  status: number | null;
  ms: number | null;
  ok: boolean;
  error?: string | null;
}

export interface ProcessInfo {
  service: string;
  name: string;
  count: number;
  memMB: number;
  cpuPct: number | null;
  handles: number;
  threads: number;
  startedAt: string | null;
}

export interface VeeamInfo {
  service: string;
  version?: string | null;
  job?: string | null;
  lastResult?: string | null; // Success, Warning, Failed
  lastAt?: string | null;
  details?: string | null;
  lastOkAt?: string | null;
  okAgeHours?: number | null;
  running?: boolean;
  runningSince?: string | null;
}

/** Événement des journaux Windows lié à Apache, EzGED ou MySQL (agent 0.4.3). service null = événement système. */
export interface ServiceEvent {
  at: string;
  service: string | null;
  kind: 'crash' | 'error' | 'startFail' | 'stopped' | 'started' | 'startType' | 'appCrash' | 'appError' | 'restart' | 'shutdown';
  source: string;
  id: number;
  user?: string | null;
  message: string;
}

export interface Snapshot {
  agentVersion?: string;
  hostname?: string;
  /** Identifiant TeamViewer lu dans le registre (agent 0.3.2+). */
  teamviewerId?: string | null;
  machineId?: string;
  collectedAt?: string;
  metrics?: {
    cpu?: number;
    memUsedPct?: number;
    memTotalMB?: number;
    uptimeHours?: number;
    disks?: DiskInfo[];
  };
  services?: ServiceInfo[];
  /** Serveur EzGED interne (port de instance.conf) : toute réponse HTTP < 500 = vivant. */
  http?: HttpCheck;
  /** Apache testé en local sur chaque port Listen de sa configuration (80/8000, 443/4430...). */
  apache?: HttpCheck[];
  /** URL publique via Apache, si configurée dans l'agent : 2xx/3xx/401/403 attendu. */
  web?: HttpCheck | null;
  backup?: {
    dir: string;
    lastFile: string | null;
    lastAt: string | null;
    sizeBytes: number | null;
    /** Taille du dump précédent, pour repérer un dump tronqué. */
    prevSizeBytes?: number | null;
    ageHours: number | null;
    /** Contrôle de lecture du dernier dump (agent 0.4.16+). ok null = non vérifiable ou en cours d'écriture. */
    integrity?: { ok: boolean | null; detail: string } | null;
  };
  /** Journal Système des dernières 24 h. */
  events?: {
    hours: number;
    shutdowns: number;
    bugchecks: number;
    diskErrors: number;
    ntfsErrors: number;
    last: { at: string; kind: string; source: string; id: number; message: string }[];
    /** Erreurs disque sur 30 jours, par disque (agent 0.4.14+). present = disque visible actuellement. */
    disks?: { disk: string; present: boolean | null; count: number; count24h: number; badBlocks: number; firstAt: string | null; lastAt: string | null }[];
  } | null;
  /** Disques physiques : SMART (predictFailure) et état Windows (2012+). null = non exposé (RAID, VM). */
  disksHealth?: {
    model: string;
    sizeGB: number;
    status: string;
    predictFailure: boolean | null;
    health: string | null;
    operational: string | null;
    /** Agent 0.4.16+ : numéro Windows, n° de série, bus (SATA, SAS, RAID, USB…), HDD/SSD et compteurs de fiabilité. */
    index?: number;
    serial?: string | null;
    busType?: string | null;
    mediaType?: string | null;
    powerOnHours?: number | null;
    temperatureC?: number | null;
    /** Usure SSD en % (0 = neuf). */
    wear?: number | null;
  }[];
  /** RAID (agent 0.4.16+) : contrôleurs, disques virtuels Storage Spaces, erreurs des pilotes RAID sur 7 jours. */
  raid?: {
    controllers: { name: string; status: string; driver: string }[];
    virtualDisks: { name: string; resiliency: string; health: string; operational: string }[];
    errors7d: number;
    errors24h: number;
    lastAt: string | null;
    lastSource: string | null;
    lastMessage: string | null;
  } | null;
  /** Erreurs des dernières 24 h dans les journaux Apache et MariaDB. */
  logs?: Record<string, { file: string; errors: number; lastAt: string | null; last: string | null; critical?: number; criticalLast?: string | null }> | null;
  /** Processus des services surveillés (somme par exécutable). cpuPct null au premier rapport. */
  processes?: ProcessInfo[];
  /** Santé de l'agent lui-même. */
  agent?: { durationMs?: number; inventory?: boolean; errors?: { name: string; error: string }[]; ps?: string; dotnet?: number | null; autoUpdate?: boolean };
  /** Veeam Agent for Windows, absent (null) si non installé. */
  veeam?: VeeamInfo | null;
  /**
   * Redémarrage mensuel planifié par la console (agent 0.4.17+), null si aucun. schedule = "FIRST SUN 23:00".
   * lastResult = code de fin de la tâche (0 = redémarrage lancé ; 2 dump en cours, 3 service non arrêté, 4 shutdown en échec).
   */
  rebootSchedule?: {
    schedule: string | null;
    enabled: boolean;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastResult: number | null;
    lastLog: string | null;
  } | null;
  queues?: Record<string, QueueInfo>;
  db?: {
    ok: boolean;
    error?: string;
    threadsConnected?: number;
    maxUsedConnections?: number;
    slowQueries?: number;
    uptimeHours?: number;
    sizeMB?: number;
  };
  pendingReboot?: boolean;
  /** Journaux Windows des dernières 24 h sur les services surveillés, le plus récent en premier. */
  serviceEvents?: ServiceEvent[];
}

export interface Inventory {
  os?: { caption?: string; version?: string; build?: string; installDate?: string };
  // ezged = révision (revision.txt), ezgedVersion = version 3.5, 4.2... (agent 0.4.4).
  versions?: { ezged?: string; ezgedVersion?: string; apache?: string; php?: string; mariadb?: string };
  ezged?: {
    root?: string;
    port?: string;
    repository?: string;
    database?: string;
    dbSizeMB?: number | null;
    // Stockage des documents ([dirs] stockagesdir) ; partial = parcours interrompu après 90 s.
    docs?: { dir?: string; found?: boolean; sizeGB?: number; files?: number; partial?: boolean; at?: string } | null;
  };
  windowsUpdates?: { pending?: number | null; lastInstalledAt?: string | null; error?: string };
  certificates?: { file: string; subject: string; notAfter: string; daysLeft: number; thumbprint?: string }[];
  // Sites Apache (agent 0.4.1) : un par <VirtualHost>, main = ServerName hors bloc.
  apacheSites?: { port: number | null; ssl: boolean; serverName: string | null; aliases: string[]; redirects: string[]; main?: boolean }[];
  // Fichiers de configuration Apache lus par l'agent (0.4.2), Include compris.
  apacheConf?: string[];
  // manufacturer, sockets, memGB, serial, biosVersion, biosDate : agent 0.4.8.
  hardware?: {
    model?: string;
    cpuName?: string;
    cores?: number;
    manufacturer?: string;
    sockets?: number;
    memGB?: number;
    serial?: string;
    biosVersion?: string;
    biosDate?: string;
  };
  /** Fichiers que le nettoyage supprimerait (agent 0.4.11). */
  cleanup?: { days: number; keepDumps: number; sets: { key: string; dirs: string[]; count: number; bytes: number }[] } | null;
}

export interface AgentReport extends Snapshot {
  inventory?: Inventory;
}
