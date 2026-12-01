import { useState } from 'react';
import { api } from '../api';
import { dateTime } from '../format';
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
  history: ActionItem[];
}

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
