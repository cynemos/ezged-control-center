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
  history: ActionItem[];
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
  queues: () => 'Fichiers bloqués dans les files (alertes « Files ») : documents jamais intégrés dans la GED.',
};

const STATUS: Record<ActionItem['status'], [string, 'ok' | 'warn' | 'crit' | 'muted']> = {
  pending: ['En attente', 'muted'],
  running: ['En cours', 'warn'],
  ok: ['Réussi', 'ok'],
  failed: ['Échec', 'crit'],
};

/** Actions à distance d'un serveur : redémarrage d'un service surveillé, resynchronisation de l'heure. */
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
