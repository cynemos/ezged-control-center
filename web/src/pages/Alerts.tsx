import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { api, type AlertRow } from '../api';
import { PageHeader, Pill, Segmented } from '../components/ui';
import { ago, dateTime } from '../format';
import { usePoll } from '../hooks';
import OutageHistory from './OutageHistory';

/** Alertes en cours regroupées par serveur : une ligne par serveur, ses alertes dessous, les critiques d'abord. */
function OpenAlerts() {
  const { data, reload } = usePoll<AlertRow[]>('/api/alerts?state=open');
  const ack = async (id: number) => {
    await api(`/api/alerts/${id}/ack`, { method: 'POST' });
    void reload();
  };

  const groups = useMemo(() => {
    const m = new Map<string, { id: string; name: string; client: string | null; alerts: AlertRow[] }>();
    for (const a of data ?? []) {
      const g = m.get(a.server_id!) ?? { id: a.server_id!, name: a.server_name ?? '?', client: a.client_name ?? null, alerts: [] };
      g.alerts.push(a);
      m.set(a.server_id!, g);
    }
    const crit = (g: { alerts: AlertRow[] }) => g.alerts.filter((a) => a.severity === 'critical').length;
    return [...m.values()].sort((a, b) => crit(b) - crit(a) || b.alerts.length - a.alerts.length || a.name.localeCompare(b.name, 'fr'));
  }, [data]);

  if (data && !groups.length) return <p className="glass rounded-xl py-12 text-center text-muted">Aucune alerte en cours. Tout va bien.</p>;
  return (
    <div className="glass animate-rise divide-y divide-white/[0.06] rounded-xl">
      {groups.map((g) => {
        const crit = g.alerts.filter((a) => a.severity === 'critical').length;
        return (
          <details key={g.id} open={crit > 0} className="group px-4 py-3">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-muted transition group-open:rotate-90">›</span>
              <Link to={`/serveurs/${g.id}`} className="font-medium hover:text-accent" onClick={(e) => e.stopPropagation()}>
                {g.name}
              </Link>
              <span className="text-xs text-muted">{g.client ?? 'non affecté'}</span>
              <span className="ml-auto flex gap-1.5">
                {crit > 0 && <Pill tone="crit">{crit} critique(s)</Pill>}
                {g.alerts.length - crit > 0 && <Pill tone="warn">{g.alerts.length - crit} alerte(s)</Pill>}
              </span>
            </summary>
            <ul className="mt-2 space-y-1.5 pl-5 text-sm">
              {g.alerts.map((a) => (
                <li key={a.id} className={`flex flex-wrap items-baseline gap-x-3 ${a.acked ? 'opacity-60' : ''}`}>
                  <span className={`h-2 w-2 shrink-0 rounded-full ${a.severity === 'critical' ? 'bg-crit' : 'bg-warn'}`} />
                  <span className="min-w-0 flex-1 break-words">
                    {a.message}
                    {a.detail && <span className="block whitespace-pre-line text-xs text-muted">{a.detail}</span>}
                  </span>
                  <span className="text-xs text-muted" title={dateTime(a.opened_at)}>
                    {ago(a.opened_at)}
                  </span>
                  {a.acked ? (
                    <span className="text-xs text-muted">prise en compte</span>
                  ) : (
                    <button onClick={() => ack(a.id)} className="text-xs text-accent hover:underline">
                      Prendre en compte
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

export default function Alerts() {
  const [tab, setTab] = useState<'ged' | 'open'>('ged');
  const { data } = usePoll<AlertRow[]>('/api/alerts?state=open', 60_000);
  const open = data ?? [];
  const crit = open.filter((a) => a.severity === 'critical').length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Alertes"
        subtitle={
          tab === 'ged' ? (
            'Arrêts d’Apache, EzGED ou MySQL : la GED était indisponible pour les utilisateurs'
          ) : (
            <>
              <b className={crit ? 'text-crit' : 'text-text'}>{crit}</b> critique(s) et <b className="text-warn">{open.length - crit}</b> avertissement(s) en
              cours, regroupés par serveur
            </>
          )
        }
        right={
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              ['ged', 'Arrêts GED'],
              ['open', `En cours (${open.length})`],
            ]}
          />
        }
      />
      {tab === 'ged' ? <OutageHistory /> : <OpenAlerts />}
    </div>
  );
}
