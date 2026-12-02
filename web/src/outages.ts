/**
 * Analyse des arrêts de la GED (Apache, EzGED, MySQL) : regroupement en incidents, arrêts répétés,
 * motifs dominants et pistes de correction. Calculs faits dans le navigateur à partir de /api/outages/history.
 */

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
  /** Cause lue dans les journaux Windows par l'agent (0.4.3+). */
  detail: string | null;
}

export const SERVICE: Record<string, string> = {
  'Apache2.4': 'Apache',
  EzGED: 'EzGED',
  MySQL: 'MySQL',
};

const STATE: Record<string, string> = {
  Stopped: 'service arrêté',
  StartPending: 'démarrage bloqué',
  StopPending: 'arrêt bloqué',
  Paused: 'service en pause',
  NotFound: 'service introuvable',
};

/** Motif lisible : la cause lue dans les journaux Windows, sinon déduite des alertes voisines, sinon l'état du service. */
export function motif(e: OutageEvent): string {
  // Cause des journaux Windows : « Arrêt brutal du service le 26/11 08:22 : ... » -> « Arrêt brutal du service ».
  const real = e.detail?.match(/^(.*?) le \d{2}\/\d{2}/)?.[1];
  if (real) return real;
  const has = (re: RegExp) => e.context.some((c) => re.test(c));
  if (has(/BugCheck/i)) return 'Écran bleu du serveur';
  if (has(/Arrêt inattendu/i)) return 'Arrêt inattendu du serveur';
  if (has(/Aucun rapport de l'agent/i)) return 'Serveur arrêté ou redémarré';
  if (has(/^Disque .* plein|disque plein/i)) return 'Disque plein';
  if (has(/MariaDB/i)) return 'Erreur MariaDB';
  if (has(/Erreurs disque|NTFS/i)) return 'Erreurs disque';
  if (has(/Mémoire/i)) return 'Mémoire saturée';
  const s = STATE[e.state] ?? e.state;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function duration(min: number): string {
  if (min < 60) return `${Math.round(min)} min`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, '0')}`;
  return `${Math.floor(min / 1440)} j ${Math.round((min % 1440) / 60)} h`;
}

/** Incident : services d'un même serveur arrêtés en même temps, comptés comme une seule interruption de la GED. */
export interface Incident {
  serverId: string;
  server: string;
  client: string | null;
  start: number;
  end: number;
  ongoing: boolean;
  services: string[];
  motif: string;
  events: OutageEvent[];
}

/** Deux arrêts d'un même serveur à moins de ce délai d'écart sont un seul incident. */
const MERGE_GAP_MS = 5 * 60_000;

export function incidents(events: OutageEvent[], now = Date.now()): Incident[] {
  const byServer = new Map<string, OutageEvent[]>();
  for (const e of events) byServer.set(e.serverId, [...(byServer.get(e.serverId) ?? []), e]);
  const out: Incident[] = [];
  for (const list of byServer.values()) {
    const sorted = [...list].sort((a, b) => a.openedAt.localeCompare(b.openedAt));
    let cur: Incident | null = null;
    for (const e of sorted) {
      const a = new Date(e.openedAt).getTime();
      const b = e.closedAt ? new Date(e.closedAt).getTime() : now;
      if (cur && a <= cur.end + MERGE_GAP_MS) {
        cur.end = Math.max(cur.end, b);
        cur.ongoing ||= !e.closedAt;
        if (!cur.services.includes(e.service)) cur.services.push(e.service);
        cur.events.push(e);
      } else {
        if (cur) out.push(cur);
        cur = { serverId: e.serverId, server: e.server, client: e.client, start: a, end: b, ongoing: !e.closedAt, services: [e.service], motif: '', events: [e] };
      }
    }
    if (cur) out.push(cur);
  }
  // Motif de l'incident : celui du premier arrêt qui a une cause réelle, sinon celui du premier arrêt.
  for (const i of out) {
    const ms = i.events.map(motif);
    i.motif = ms.find((m, k) => i.events[k].detail || i.events[k].context.length) ?? ms[0];
  }
  return out.sort((a, b) => b.start - a.start);
}

export const minutesOf = (i: Incident) => (i.end - i.start) / 60_000;

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Arrêts répétés : au moins REPEAT_MIN incidents d'un serveur dans une fenêtre de REPEAT_DAYS jours. */
export const REPEAT_MIN = 3;
export const REPEAT_DAYS = 7;
/** Rafale serrée : REPEAT_MIN incidents ou plus en moins de 48 h. */
const TIGHT_MS = 48 * 3600_000;

export interface Burst {
  serverId: string;
  server: string;
  client: string | null;
  items: Incident[];
  start: number;
  end: number;
  tight: boolean;
  ongoing: boolean;
  downtime: number;
  analysis: string[];
  advice: string[];
}

export function bursts(all: Incident[]): Burst[] {
  const win = REPEAT_DAYS * 86_400_000;
  const byServer = new Map<string, Incident[]>();
  for (const i of all) byServer.set(i.serverId, [...(byServer.get(i.serverId) ?? []), i]);
  const out: Burst[] = [];
  for (const list of byServer.values()) {
    const s = [...list].sort((a, b) => a.start - b.start);
    // Fenêtres glissantes de REPEAT_DAYS jours contenant au moins REPEAT_MIN incidents, fusionnées quand elles se chevauchent.
    const groups: Incident[][] = [];
    let j = 0;
    for (let i = 0; i < s.length; i++) {
      while (s[i].start - s[j].start > win) j++;
      if (i - j + 1 >= REPEAT_MIN) {
        const g = groups.at(-1);
        const w = s.slice(j, i + 1);
        if (g && w[0].start <= g.at(-1)!.start) {
          for (const x of w) if (!g.includes(x)) g.push(x);
        } else {
          groups.push(w);
        }
      }
    }
    for (const items of groups) {
      let tight = false;
      for (let a = 0; a + REPEAT_MIN - 1 < items.length; a++) if (items[a + REPEAT_MIN - 1].start - items[a].start <= TIGHT_MS) tight = true;
      const b: Burst = {
        serverId: items[0].serverId,
        server: items[0].server,
        client: items[0].client,
        items,
        start: items[0].start,
        end: Math.max(...items.map((x) => x.end)),
        tight,
        ongoing: items.some((x) => x.ongoing),
        downtime: items.reduce((t, x) => t + minutesOf(x), 0),
        analysis: [],
        advice: [],
      };
      analyse(b);
      out.push(b);
    }
  }
  // Les plus récentes d'abord : une rafale en cours ou d'hier est plus urgente qu'une rafale du mois dernier.
  return out.sort((a, b) => Number(b.ongoing) - Number(a.ongoing) || b.end - a.end);
}

/** Pistes de correction par motif. */
const ADVICE: [RegExp, string][] = [
  [/écran bleu/i, 'Écran bleu : lire les fichiers C:\\Windows\\Minidump (pilote ou matériel), vérifier la RAM et les mises à jour de pilotes.'],
  [/arrêt inattendu|arrêté ou redémarré/i, 'Le serveur entier s’arrête : vérifier l’onduleur et l’alimentation, puis les redémarrages programmés (Windows Update).'],
  [/disque plein/i, 'Disque plein : libérer de l’espace (bouton « Nettoyage » de la fiche serveur) et surveiller la tendance « disque plein dans X j ».'],
  [/mariadb/i, 'Erreur MariaDB : lire le journal MariaDB sur la fiche serveur (tables corrompues, mémoire, fichier ibdata).'],
  [/erreurs disque/i, 'Erreurs disque : contrôler l’état SMART (page Matériel) et sauvegarder sans attendre.'],
  [/mémoire/i, 'Mémoire saturée : repérer le processus en cause (fiche serveur, processus surveillés), ajouter de la RAM si besoin.'],
  [/brutal|plant|crash|terminé de façon inattendue/i, 'Le service plante : lire le journal Application à l’heure de l’arrêt (module PHP, extension, mise à jour récente).'],
  [/arrêté par|arrêt demandé|arrêt normal|manuel/i, 'Arrêt volontaire : quelqu’un ou un script arrête le service (tâche planifiée, sauvegarde, intervention).'],
];

function analyse(b: Burst) {
  const n = b.items.length;
  const spanH = (b.items.at(-1)!.start - b.items[0].start) / 3600_000;
  b.analysis.push(`${n} arrêts en ${spanH < 48 ? `${Math.max(1, Math.round(spanH))} h` : `${Math.round(spanH / 24)} jours`}, ${duration(b.downtime)} d’indisponibilité au total.`);

  // Motif dominant.
  const motifs = new Map<string, number>();
  for (const i of b.items) motifs.set(i.motif, (motifs.get(i.motif) ?? 0) + 1);
  const [top, topN] = [...motifs.entries()].sort((x, y) => y[1] - x[1])[0];
  b.analysis.push(topN === n ? `Même motif à chaque fois : ${top.toLowerCase()}.` : `Motif le plus fréquent : ${top.toLowerCase()} (${topN} sur ${n}).`);

  // Service en cause.
  const svc = new Map<string, number>();
  for (const i of b.items) for (const s of i.services) svc.set(s, (svc.get(s) ?? 0) + 1);
  const svcs = [...svc.entries()].sort((x, y) => y[1] - x[1]);
  if (svcs.length === 1) b.analysis.push(`Toujours ${SERVICE[svcs[0][0]] ?? svcs[0][0]} seul.`);
  else if (b.items.every((i) => i.services.length > 1)) b.analysis.push('Plusieurs services tombent ensemble : cause commune au serveur (redémarrage, disque, mémoire).');

  // Heure fixe : la majorité des arrêts dans la même tranche de deux heures.
  const hours = b.items.map((i) => new Date(i.start).getHours());
  let best = [0, 0];
  for (let h = 0; h < 24; h++) {
    const c = hours.filter((x) => x === h || x === (h + 1) % 24).length;
    if (c > best[1]) best = [h, c];
  }
  if (best[1] >= 3 && best[1] / n >= 0.6)
    b.analysis.push(`Souvent entre ${best[0]} h et ${(best[0] + 2) % 24} h (${best[1]} sur ${n}) : tâche planifiée, sauvegarde ou redémarrage programmé probable.`);

  // Durée des reprises.
  const med = median(b.items.map(minutesOf)) ?? 0;
  if (med < 10) b.analysis.push(`Reprises rapides (${duration(med)} en médiane) : le service repart seul ou est relancé aussitôt.`);
  else if (med > 240) b.analysis.push(`Reprises lentes (${duration(med)} en médiane) : vérifier que les alertes arrivent bien à quelqu’un.`);

  // Rythme qui s'accélère : les écarts entre arrêts se réduisent.
  if (n >= 4) {
    const gaps = b.items.slice(1).map((x, k) => x.start - b.items[k].start);
    const half = Math.floor(gaps.length / 2);
    const first = gaps.slice(0, half).reduce((t, x) => t + x, 0) / half;
    const last = gaps.slice(-half).reduce((t, x) => t + x, 0) / half;
    if (last < first / 2) b.analysis.push('Les arrêts se rapprochent : la situation se dégrade.');
  }

  for (const [re, text] of ADVICE) if (re.test(top) && !b.advice.includes(text)) b.advice.push(text);
  if (best[1] >= 3 && best[1] / n >= 0.6) b.advice.push('Comparer l’heure des arrêts avec le Planificateur de tâches et l’heure du dump ou de la sauvegarde Veeam.');
  if (!b.advice.length) b.advice.push('Lire la cause affichée sous chaque arrêt (journaux Windows) et le journal Application à l’heure de l’arrêt.');
}
