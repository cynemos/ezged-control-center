import { useState } from 'react';
import { api } from '../api';
import { bytes, dateTime } from '../format';
import { usePoll } from '../hooks';
import { Button, Card, Pill } from './ui';

interface ActionItem {
  id: string;
  kind: string;
  target: string | null;
  source: 'console' | 'auto';
  requestedBy: string | null;
  status: 'pending' | 'running' | 'ok' | 'failed';
  message: string | null;
  requestedAt: string;
  updatedAt: string;
}

interface ActionsResponse {
  agentMin: string;
  agentOk: boolean;
  autoRestart: boolean;
  kinds: Record<string, string>;
  services: { name: string; label: string; status: string }[];
  cleanup: CleanupView;
  reboot: RebootView;
  history: ActionItem[];
}

interface RebootView {
  agentMin: string;
  agentOk: boolean;
  current: {
    schedule: string | null;
    enabled: boolean;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastResult: number | null;
    lastLog: string | null;
  } | null;
  dumpAt: string | null;
  veeamAt: string | null;
  hardwareRisks: string[];
}

const WEEKS: [string, string][] = [
  ['FIRST', '1er'],
  ['SECOND', '2e'],
  ['THIRD', '3e'],
  ['FOURTH', '4e'],
  ['LAST', 'dernier'],
];
const DAYS: [string, string][] = [
  ['MON', 'lundi'],
  ['TUE', 'mardi'],
  ['WED', 'mercredi'],
  ['THU', 'jeudi'],
  ['FRI', 'vendredi'],
  ['SAT', 'samedi'],
  ['SUN', 'dimanche'],
];
// Codes de fin du script de redémarrage (agent) et du Planificateur de tâches.
const REBOOT_RESULT: Record<number, string> = {
  0: 'redémarrage lancé',
  2: 'annulé : dump en cours',
  3: 'annulé : service non arrêté',
  4: 'annulé : shutdown en échec',
  267009: 'en cours',
  267011: 'jamais lancé',
};

/** « FIRST SUN 23:00 » -> « 1er dimanche du mois à 23:00 ». */
function scheduleLabel(spec: string | null): string {
  const [w, d, t] = (spec ?? '').split(' ');
  const week = WEEKS.find(([k]) => k === w)?.[1];
  const day = DAYS.find(([k]) => k === d)?.[1];
  return week && day && t ? `${week} ${day} du mois à ${t}` : (spec ?? 'créneau inconnu');
}

/** Minutes depuis minuit, heure locale du navigateur (celle des serveurs, en France). */
function minuteOfDay(iso: string): number {
  const d = new Date(iso);
  return d.getHours() * 60 + d.getMinutes();
}

/** Le créneau tombe-t-il de 30 min avant à 2 h après l'heure habituelle (dump, Veeam) ? */
function overlaps(time: string, iso: string | null): boolean {
  if (!iso || Number.isNaN(Date.parse(iso))) return false;
  const slot = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const diff = (slot - minuteOfDay(iso) + 1440) % 1440;
  return diff <= 120 || diff >= 1440 - 30;
}

function hhmm(iso: string): string {
  return new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

interface CleanupView {
  agentMin: string;
  agentOk: boolean;
  known: boolean;
  computedAt: string | null;
  days: number;
  keepDumps: number;
  sets: { key: string; label: string; dirs: string[]; count: number; bytes: number }[];
}

// Précisions affichées sous chaque catégorie du nettoyage.
const CLEANUP_HINT: Record<string, (c: CleanupView) => string> = {
  dumps: (c) => `Les ${c.keepDumps} dumps les plus récents sont toujours gardés.`,
  apacheLogs: () => 'Journaux .log et leurs rotations ; le journal en cours est récent, donc gardé.',
  ezgedLogs: () => 'Journaux .log et leurs rotations du dossier logdir et de jobd.',
  temp: () => 'Windows\\Temp et cache de téléchargement de Windows Update.',
  queues: () =>
    'Fichiers bloqués dans les files (alertes « Files »), dossier de dépôt wait compris : documents jamais intégrés dans la GED.',
};

const STATUS: Record<ActionItem['status'], [string, 'ok' | 'warn' | 'crit' | 'muted']> = {
  pending: ['En attente', 'muted'],
  running: ['En cours', 'warn'],
  ok: ['Réussi', 'ok'],
  failed: ['Échec', 'crit'],
};

/** Actions à distance d'un serveur : redémarrage d'un service, resynchronisation de l'heure, redémarrage mensuel, nettoyage. */
export function RemoteActions({ serverId, agentVersion }: { serverId: string; agentVersion: string | null }) {
  const { data, error, reload } = usePoll<ActionsResponse>(`/api/servers/${serverId}/actions`, 10_000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  if (error) return <Card title="Actions à distance"><p className="text-sm text-crit">{error}</p></Card>;
  if (!data) return null;

  const active = (kind: string, target: string | null) =>
    data.history.some((h) => h.kind === kind && h.target === target && (h.status === 'pending' || h.status === 'running'));

  async function run(kind: string, target: string | null, confirmText: string) {
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    setMsg(null);
    try {
      await api(`/api/servers/${serverId}/actions`, { method: 'POST', json: { kind, target } });
      setMsg({ ok: true, text: "Demande enregistrée : l'agent l'exécute à son prochain rapport (une minute au plus)." });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
      void reload();
    }
  }

  async function cancel(id: string) {
    try {
      await api(`/api/actions/${id}/cancel`, { method: 'POST' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
    void reload();
  }

  return (
    <Card
      title="Actions à distance"
      right={
        <span className="text-xs text-muted" title="Réglage dans Paramètres">
          redémarrage auto {data.autoRestart ? 'activé' : 'désactivé'}
        </span>
      }
    >
      {!data.agentOk ? (
        <p className="text-sm text-muted">
          Agent {agentVersion ?? '?'} : la version {data.agentMin} est nécessaire. Elle s'installe d'elle-même au prochain rapport si la mise à
          jour automatique est active.
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {data.services.map((sv) => (
            <Button
              key={sv.name}
              disabled={busy || active('restart-service', sv.name)}
              onClick={() =>
                run(
                  'restart-service',
                  sv.name,
                  sv.status === 'Running'
                    ? `Redémarrer le service ${sv.label} ? EzGED sera indisponible quelques secondes pour les utilisateurs.`
                    : `Démarrer le service ${sv.label} (actuellement ${sv.status}) ?`,
                )
              }
            >
              {sv.status === 'Running' ? 'Redémarrer' : 'Démarrer'} {sv.label}
            </Button>
          ))}
          <Button
            disabled={busy || active('time-resync', null)}
            onClick={() => run('time-resync', null, "Resynchroniser l'heure du serveur (w32tm /resync) ?")}
          >
            Resynchroniser l'heure
          </Button>
        </div>
      )}
      {msg && <p className={`mt-2 text-sm ${msg.ok ? 'text-ok' : 'text-crit'}`}>{msg.text}</p>}

      {data.agentOk && (
        <RebootPlanner
          r={data.reboot}
          agentVersion={agentVersion}
          busy={busy || data.history.some((h) => h.kind.startsWith('reboot-') && (h.status === 'pending' || h.status === 'running'))}
          onRun={run}
        />
      )}

      {data.agentOk && (
        <Cleanup
          c={data.cleanup}
          agentVersion={agentVersion}
          busy={busy || active('cleanup', null) || data.history.some((h) => h.kind === 'cleanup' && (h.status === 'pending' || h.status === 'running'))}
          onRun={(target, text) => run('cleanup', target, text)}
        />
      )}

      {data.history.length > 0 && (
        <ul className="mt-4 space-y-2 border-t border-white/[0.06] pt-3 text-sm">
          {data.history.map((h) => {
            const [label, tone] = STATUS[h.status] ?? [h.status, 'muted'];
            return (
              <li key={h.id} className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Pill tone={tone}>{label}</Pill>
                  <span>
                    {data.kinds[h.kind] ?? h.kind}
                    {h.target ? ` ${h.target}` : ''}
                  </span>
                  <span className="text-xs text-muted">
                    {dateTime(h.requestedAt)} · {h.source === 'auto' ? 'automatique' : (h.requestedBy ?? 'console')}
                  </span>
                  {h.status === 'pending' && (
                    <button className="text-xs text-muted underline hover:text-text" onClick={() => void cancel(h.id)}>
                      annuler
                    </button>
                  )}
                </div>
                {h.message && <div className="break-words text-xs text-muted">{h.message}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** Redémarrage mensuel planifié : arrêt propre d'EzGED, Apache et MariaDB par l'agent, puis redémarrage. */
function RebootPlanner({
  r,
  agentVersion,
  busy,
  onRun,
}: {
  r: RebootView;
  agentVersion: string | null;
  busy: boolean;
  onRun: (kind: string, target: string | null, confirmText: string) => void;
}) {
  const [cw, cd, ct] = (r.current?.schedule ?? '').split(' ');
  const [week, setWeek] = useState(cw || 'FIRST');
  const [day, setDay] = useState(cd || 'SUN');
  const [time, setTime] = useState(ct || '23:00');
  const spec = `${week} ${day} ${time}`;
  const validTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  const warnings = [
    overlaps(time, r.dumpAt) && `le dump MariaDB tourne habituellement vers ${hhmm(r.dumpAt!)} : un redémarrage pendant le dump le rend inutilisable`,
    overlaps(time, r.veeamAt) && `la sauvegarde Veeam tourne habituellement vers ${hhmm(r.veeamAt!)}`,
  ].filter(Boolean) as string[];
  const cur = r.current;
  const result = cur?.lastResult === null || cur?.lastResult === undefined ? null : (REBOOT_RESULT[cur.lastResult] ?? `code ${cur.lastResult}`);

  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-medium">Redémarrage mensuel</span>
        {cur ? (
          <Pill tone={cur.enabled ? 'ok' : 'warn'}>{cur.enabled ? scheduleLabel(cur.schedule) : 'tâche désactivée'}</Pill>
        ) : (
          r.agentOk && <span className="text-xs text-muted">non planifié</span>
        )}
      </div>
      {!r.agentOk ? (
        <p className="text-sm text-muted">Agent {agentVersion ?? '?'} : la version {r.agentMin} est nécessaire.</p>
      ) : (
        <div className="space-y-2 text-sm">
          {cur && (
            <div className="text-xs text-muted">
              Prochain : {cur.nextRunAt ? dateTime(cur.nextRunAt) : '—'}
              {cur.lastRunAt && (
                <>
                  {' '}
                  · dernier lancement {dateTime(cur.lastRunAt)}
                  {result && <span className={cur.lastResult === 0 ? '' : 'text-warn'}> ({result})</span>}
                </>
              )}
              {cur.lastLog && <div className="break-words">{cur.lastLog}</div>}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <select value={week} onChange={(e) => setWeek(e.target.value)} aria-label="Semaine du mois">
              {WEEKS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            <select value={day} onChange={(e) => setDay(e.target.value)} aria-label="Jour">
              {DAYS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            <span className="text-muted">du mois à</span>
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} aria-label="Heure" className="w-28" />
            <Button
              disabled={busy || !validTime || r.hardwareRisks.length > 0}
              onClick={() =>
                onRun(
                  'reboot-schedule',
                  spec,
                  `Planifier le redémarrage du serveur le ${scheduleLabel(spec)} ?\n\n` +
                    "À chaque passage, l'agent attend la fin d'un dump en cours, arrête proprement EzGED, Apache puis MariaDB, " +
                    'puis redémarre Windows. La GED est indisponible quelques minutes ; les alertes sont suspendues 30 min.' +
                    (warnings.length ? `\n\nAttention : ${warnings.join(' ; ')}.` : ''),
                )
              }
            >
              {cur ? 'Modifier' : 'Planifier'}
            </Button>
            {cur && (
              <Button
                disabled={busy}
                onClick={() => onRun('reboot-unschedule', null, 'Supprimer le redémarrage mensuel planifié de ce serveur ?')}
              >
                Supprimer
              </Button>
            )}
          </div>
          {r.hardwareRisks.length > 0 ? (
            <p className="text-xs text-crit">Risque matériel critique ouvert : un serveur qui redémarre pourrait ne pas revenir. {r.hardwareRisks[0]}</p>
          ) : (
            warnings.map((w) => (
              <p key={w} className="text-xs text-warn">
                Attention : {w}.
              </p>
            ))
          )}
          <p className="text-xs text-muted">
            Arrêt propre d'EzGED, Apache et MariaDB avant le redémarrage ; annulé si un dump est en cours depuis plus d'une heure ou si MariaDB ne
            s'arrête pas. Pas de rattrapage si le serveur était éteint au créneau.
          </p>
        </div>
      )}
    </div>
  );
}

function Cleanup({
  c,
  agentVersion,
  busy,
  onRun,
}: {
  c: CleanupView;
  agentVersion: string | null;
  busy: boolean;
  onRun: (target: string, confirmText: string) => void;
}) {
  // Files décochées par défaut : ce sont des documents jamais intégrés, à regarder avant de les supprimer.
  const [picked, setPicked] = useState<Set<string>>(() => new Set(['dumps', 'apacheLogs', 'ezgedLogs', 'temp']));
  const chosen = c.sets.filter((x) => picked.has(x.key) && x.count > 0);
  const total = chosen.reduce((a, x) => ({ n: a.n + x.count, b: a.b + x.bytes }), { n: 0, b: 0 });

  function toggle(key: string, on: boolean) {
    setPicked((p) => {
      const n = new Set(p);
      if (on) n.add(key);
      else n.delete(key);
      return n;
    });
  }

  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-medium">Nettoyage des fichiers de plus de {c.days} jours</span>
        {c.known && <span className="text-xs text-muted">aperçu calculé {dateTime(c.computedAt)}</span>}
      </div>
      {!c.agentOk ? (
        <p className="text-sm text-muted">Agent {agentVersion ?? '?'} : la version {c.agentMin} est nécessaire.</p>
      ) : !c.known ? (
        <p className="text-sm text-muted">Aperçu pas encore reçu : il arrive avec l'inventaire suivant de l'agent.</p>
      ) : (
        <>
          <ul className="space-y-2 text-sm">
            {c.sets.map((x) => (
              <li key={x.key} className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="!p-0 mt-1"
                  checked={picked.has(x.key)}
                  disabled={x.count === 0}
                  onChange={(e) => toggle(x.key, e.target.checked)}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className={x.key === 'queues' && x.count > 0 ? 'text-warn' : ''}>{x.label}</span>
                    <span className="tabular-nums text-muted">
                      {x.count ? `${x.count} fichier(s) · ${bytes(x.bytes)}` : 'rien à supprimer'}
                    </span>
                  </div>
                  <div className="break-all text-xs text-muted">
                    {CLEANUP_HINT[x.key]?.(c)} {x.dirs.length ? x.dirs.join(' · ') : 'dossier introuvable'}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <div className="mt-3">
            <Button
              variant="danger"
              disabled={busy || chosen.length === 0}
              onClick={() =>
                onRun(
                  chosen.map((x) => x.key).join(','),
                  `Supprimer définitivement les fichiers de plus de ${c.days} jours ?\n\n` +
                    chosen.map((x) => `- ${x.label} : ${x.count} fichier(s), ${bytes(x.bytes)}`).join('\n') +
                    (chosen.some((x) => x.key === 'queues') ? '\n\nAttention : les fichiers des files sont des documents jamais intégrés dans la GED.' : '') +
                    "\n\nL'agent recalcule la liste au moment de supprimer : elle peut avoir un peu changé depuis l'aperçu.",
                )
              }
            >
              Supprimer {total.n ? `${total.n} fichier(s), ${bytes(total.b)}` : ''}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
