import { type ReactNode, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { ServerSummary } from '../api';
import { Card, Pill, Segmented } from '../components/ui';
import { dateTime } from '../format';
import { usePoll } from '../hooks';
import { type Burst, bursts, duration, type Incident, incidents, median, minutesOf, motif, type OutageEvent, REPEAT_DAYS, REPEAT_MIN, SERVICE } from '../outages';

const DAY = 86_400_000;

function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function csv(rows: OutageEvent[]) {
  const cell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    ['Client', 'Serveur', 'Service', 'Motif', 'État', 'Arrêt', 'Reprise', 'Durée (min)', 'Contexte'],
    ...rows.map((e) => [
      e.client ?? '',
      e.server,
      SERVICE[e.service] ?? e.service,
      motif(e),
      e.state,
      dateTime(e.openedAt),
      e.closedAt ? dateTime(e.closedAt) : 'en cours',
      e.minutes,
      e.context.join(' | '),
    ]),
  ];
  const blob = new Blob(['﻿' + lines.map((l) => l.map(cell).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `arrets-ged-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

const dayLabel = (t: number) => new Date(t).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
const pctFr = (x: number) => `${(x * 100).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;

/** Infobulle commune aux graphiques : suit la souris, lignes de texte. */
type Tip = { x: number; y: number; lines: string[] } | null;
function Tooltip({ tip }: { tip: Tip }) {
  if (!tip) return null;
  return (
    <div
      className="pointer-events-none fixed z-50 max-w-xs rounded-lg border border-line bg-panel-2/95 px-3 py-2 text-xs shadow-xl backdrop-blur"
      style={{ left: Math.min(tip.x + 14, window.innerWidth - 300), top: tip.y + 14 }}
    >
      {tip.lines.map((l, i) => (
        <div key={i} className={i ? 'text-muted' : 'font-medium text-text'}>
          {l}
        </div>
      ))}
    </div>
  );
}

function Kpi({ value, label, sub, tone = 'text' }: { value: ReactNode; label: string; sub?: ReactNode; tone?: 'ok' | 'warn' | 'crit' | 'muted' | 'text' }) {
  const color = { ok: 'text-ok', warn: 'text-warn', crit: 'text-crit', muted: 'text-muted', text: 'text-text' }[tone];
  return (
    <div className="glass animate-rise rounded-xl px-4 py-3">
      <div className={`text-3xl font-bold tabular-nums ${color}`}>{value}</div>
      <div className="text-xs text-muted">{label}</div>
      {sub && <div className="mt-1 text-[11px] text-muted">{sub}</div>}
    </div>
  );
}

/** Intensité d'une case du calendrier : rouge de plus en plus franc avec le nombre d'arrêts. */
function heat(n: number): string {
  if (!n) return 'rgb(255 255 255 / 0.04)';
  return `color-mix(in srgb, var(--color-crit) ${n >= 3 ? 100 : n === 2 ? 65 : 38}%, transparent)`;
}

/** Calendrier : une ligne par serveur, une case par jour (par semaine au-delà de 90 jours). */
function Calendar({ list, days, from, setTip, bursty }: { list: Incident[]; days: number; from: number; setTip: (t: Tip) => void; bursty: Set<string> }) {
  const step = days > 90 ? 7 * DAY : DAY;
  const start = new Date(from);
  start.setHours(0, 0, 0, 0);
  const cols = Math.ceil((Date.now() - start.getTime()) / step);
  const servers = new Map<string, { id: string; name: string; client: string | null; cells: Incident[][] }>();
  for (const i of list) {
    const c = Math.floor((i.start - start.getTime()) / step);
    if (c < 0 || c >= cols) continue;
    const s = servers.get(i.serverId) ?? { id: i.serverId, name: i.server, client: i.client, cells: Array.from({ length: cols }, () => []) };
    s.cells[c].push(i);
    servers.set(i.serverId, s);
  }
  const rows = [...servers.values()]
    .map((s) => ({ ...s, n: s.cells.reduce((t, c) => t + c.length, 0) }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'fr'))
    .slice(0, 15);
  const hidden = servers.size - rows.length;
  // Repères de dates sous la grille : environ six étiquettes.
  const every = Math.max(1, Math.round(cols / 6));

  if (!rows.length) return <p className="text-sm text-muted">Aucun arrêt sur la période.</p>;
  return (
    <div>
      <div className="space-y-[3px]">
        {rows.map((r) => (
          <div key={r.id} className="flex items-center gap-3">
            <Link to={`/serveurs/${r.id}`} className="w-40 shrink-0 truncate text-xs hover:text-accent sm:w-48" title={`${r.name} · ${r.client ?? 'non affecté'}`}>
              {bursty.has(r.id) && <span className="mr-1 text-crit">●</span>}
              {r.name}
            </Link>
            <div className="flex min-w-0 flex-1 gap-[2px]">
              {r.cells.map((c, k) => (
                <div
                  key={k}
                  className="h-4 min-w-[3px] flex-1 rounded-[3px] transition hover:outline hover:outline-1 hover:outline-text/70"
                  style={{ background: heat(c.length) }}
                  onMouseMove={(e) =>
                    setTip({
                      x: e.clientX,
                      y: e.clientY,
                      lines: [
                        `${r.name} · ${step === DAY ? dayLabel(start.getTime() + k * step) : `semaine du ${dayLabel(start.getTime() + k * step)}`}`,
                        c.length ? `${c.length} arrêt(s), ${duration(c.reduce((t, i) => t + minutesOf(i), 0))}` : 'aucun arrêt',
                        ...c.slice(0, 4).map((i) => `${new Date(i.start).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} ${i.services.map((s) => SERVICE[s] ?? s).join('+')} : ${i.motif}`),
                      ],
                    })
                  }
                  onMouseLeave={() => setTip(null)}
                />
              ))}
            </div>
            <span className="w-6 shrink-0 text-right text-xs tabular-nums text-muted">{r.n}</span>
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex items-start gap-3">
        <span className="w-40 shrink-0 sm:w-48" />
        <div className="relative h-4 min-w-0 flex-1 text-[10px] text-muted">
          {Array.from({ length: cols }, (_, k) => k)
            .filter((k) => k % every === 0)
            .map((k) => (
              <span key={k} className="absolute" style={{ left: `${(k / cols) * 100}%` }}>
                {dayLabel(start.getTime() + k * step)}
              </span>
            ))}
        </div>
        <span className="w-6 shrink-0" />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3 text-[11px] text-muted">
        <span>Arrêts {step === DAY ? 'par jour' : 'par semaine'} :</span>
        {[1, 2, 3].map((n) => (
          <span key={n} className="inline-flex items-center gap-1">
            <span className="inline-block h-3 w-3 rounded-[3px]" style={{ background: heat(n) }} />
            {n === 3 ? '3 et plus' : n}
          </span>
        ))}
        <span className="inline-flex items-center gap-1">
          <span className="text-crit">●</span> arrêts répétés
        </span>
        {hidden > 0 && <span>· {hidden} autre(s) serveur(s) avec moins d'arrêts</span>}
      </div>
    </div>
  );
}

/** Heure de début des arrêts : 24 colonnes, pour repérer une tâche planifiée ou une sauvegarde. */
function HourChart({ list, setTip }: { list: Incident[]; setTip: (t: Tip) => void }) {
  const counts = Array.from({ length: 24 }, (_, h) => list.filter((i) => new Date(i.start).getHours() === h));
  const max = Math.max(1, ...counts.map((c) => c.length));
  const peak = counts.reduce((b, c, h) => (c.length > counts[b].length ? h : b), 0);
  const night = counts.slice(0, 7).reduce((t, c) => t + c.length, 0) + counts.slice(21).reduce((t, c) => t + c.length, 0);
  return (
    <div>
      <div className="flex h-36 items-end gap-[3px] border-b border-line/70">
        {counts.map((c, h) => (
          <div
            key={h}
            className="group flex h-full flex-1 items-end"
            onMouseMove={(e) =>
              setTip({
                x: e.clientX,
                y: e.clientY,
                lines: [`${h} h – ${h + 1} h`, `${c.length} arrêt(s)`, ...[...new Set(c.map((i) => i.server))].slice(0, 4)],
              })
            }
            onMouseLeave={() => setTip(null)}
          >
            <div
              className="w-full rounded-t-[4px] bg-[var(--color-s1)] transition group-hover:brightness-125"
              style={{ height: `${(c.length / max) * 100}%`, minHeight: c.length ? 3 : 0 }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex text-[10px] text-muted">
        {counts.map((_, h) => (
          <span key={h} className="flex-1 text-center">
            {h % 3 === 0 ? h : ''}
          </span>
        ))}
      </div>
      {list.length > 0 && (
        <p className="mt-2 text-xs text-muted">
          Pic entre {peak} h et {peak + 1} h ({counts[peak].length} arrêt(s)). {Math.round((night / list.length) * 100)} % des arrêts la nuit (21 h – 7 h)
          {night / list.length >= 0.5 ? ' : piste d’une tâche planifiée, d’une sauvegarde ou de Windows Update.' : '.'}
        </p>
      )}
    </div>
  );
}

/** Motifs : nombre d'arrêts et durée cumulée par cause. */
function Motifs({ list }: { list: Incident[] }) {
  const m = new Map<string, { n: number; min: number }>();
  for (const i of list) {
    const x = m.get(i.motif) ?? { n: 0, min: 0 };
    x.n++;
    x.min += minutesOf(i);
    m.set(i.motif, x);
  }
  const rows = [...m.entries()].sort((a, b) => b[1].n - a[1].n);
  const max = Math.max(1, ...rows.map(([, x]) => x.n));
  if (!rows.length) return <p className="text-sm text-muted">Aucun arrêt sur la période.</p>;
  return (
    <ul className="space-y-2.5">
      {rows.slice(0, 8).map(([label, x]) => (
        <li key={label} className="text-sm">
          <div className="mb-1 flex items-baseline justify-between gap-3">
            <span className="min-w-0 break-words">{label}</span>
            <span className="shrink-0 tabular-nums text-muted">
              {x.n} · {duration(x.min)}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.05]">
            <div className="h-full rounded-full bg-[var(--color-s2)]" style={{ width: `${(x.n / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Frise d'une rafale : chaque arrêt placé sur la durée de la rafale, largeur selon sa durée. */
function BurstStrip({ b, setTip }: { b: Burst; setTip: (t: Tip) => void }) {
  const span = Math.max(b.end - b.start, 3600_000);
  return (
    <div className="relative h-5 rounded-md bg-white/[0.04]">
      {b.items.map((i, k) => (
        <div
          key={k}
          className="absolute inset-y-0.5 rounded-[3px] bg-crit hover:brightness-125"
          style={{ left: `${((i.start - b.start) / span) * 100}%`, width: `max(4px, ${((i.end - i.start) / span) * 100}%)` }}
          onMouseMove={(e) =>
            setTip({
              x: e.clientX,
              y: e.clientY,
              lines: [dateTime(new Date(i.start).toISOString()), `${i.services.map((s) => SERVICE[s] ?? s).join(' + ')} · ${duration(minutesOf(i))}`, i.motif],
            })
          }
          onMouseLeave={() => setTip(null)}
        />
      ))}
    </div>
  );
}

function Bursts({ list, setTip }: { list: Burst[]; setTip: (t: Tip) => void }) {
  return (
    <Card
      title="Arrêts répétés"
      right={
        <span className="text-xs text-muted">
          {REPEAT_MIN} arrêts ou plus en {REPEAT_DAYS} jours sur un même serveur
        </span>
      }
    >
      {!list.length ? (
        <p className="text-sm text-ok">Aucun serveur n’a eu d’arrêts répétés sur la période.</p>
      ) : (
        <ul className="space-y-4">
          {list.map((b) => (
            <li key={`${b.serverId}-${b.start}`} className={`rounded-lg border-l-[3px] bg-black/20 p-3 ${b.tight || b.ongoing ? 'border-crit' : 'border-warn'}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <Link to={`/serveurs/${b.serverId}`} className="font-medium hover:text-accent">
                    {b.server}
                  </Link>
                  <span className="ml-2 text-xs text-muted">{b.client ?? 'non affecté'}</span>
                </div>
                <div className="flex items-center gap-2 text-xs text-muted">
                  {b.ongoing && <Pill tone="crit">en cours</Pill>}
                  {b.tight && <Pill tone="crit">rafale &lt; 48 h</Pill>}
                  du {dateTime(new Date(b.start).toISOString())} au {dateTime(new Date(b.end).toISOString())}
                </div>
              </div>
              <div className="mt-2">
                <BurstStrip b={b} setTip={setTip} />
              </div>
              <ul className="mt-2 space-y-0.5 text-sm">
                {b.analysis.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
              <ul className="mt-2 space-y-0.5 text-xs text-accent">
                {b.advice.map((a) => (
                  <li key={a}>→ {a}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Onglet « Arrêts GED » de la page Alertes : indicateurs, arrêts répétés, calendrier, heures et motifs des arrêts. */
export default function OutageHistory() {
  const [days, setDays] = useState<'7' | '30' | '90' | '180'>('30');
  const [q, setQ] = useState('');
  const [tip, setTip] = useState<Tip>(null);
  const d = Number(days);
  // Deux périodes chargées pour comparer avec la précédente (au plus 180 jours conservés).
  const { data } = usePoll<OutageEvent[]>(`/api/outages/history?days=${Math.min(d * 2, 180)}`, 60_000);
  const { data: servers } = usePoll<ServerSummary[]>('/api/servers', 300_000);

  const a = useMemo(() => {
    const f = fold(q.trim());
    const now = Date.now();
    const from = now - d * DAY;
    const events = (data ?? []).filter((e) => !f || fold(`${e.client ?? ''} ${e.server} ${e.service} ${motif(e)}`).includes(f));
    const all = incidents(events, now);
    const cur = all.filter((i) => i.end >= from);
    const prev = d * 2 <= 180 ? all.filter((i) => i.start >= from - d * DAY && i.start < from).length : null;
    const downtime = cur.reduce((t, i) => t + (i.end - Math.max(i.start, from)) / 60_000, 0);
    const monitored = (servers ?? []).filter((s) => s.lastSeen).length;
    const avail = monitored ? 1 - downtime / (monitored * d * 1440) : null;
    const rep = bursts(all).filter((b) => b.end >= from);
    return {
      from,
      events: events.filter((e) => (e.closedAt ? new Date(e.closedAt).getTime() : now) >= from),
      cur,
      prev,
      downtime,
      avail,
      med: median(cur.filter((i) => !i.ongoing).map(minutesOf)),
      longest: cur.reduce<Incident | null>((m, i) => (!m || minutesOf(i) > minutesOf(m) ? i : m), null),
      bursts: rep,
      affected: new Set(cur.map((i) => i.serverId)).size,
    };
  }, [data, servers, q, d]);

  // Récapitulatif par serveur : incidents, durée cumulée, plus long arrêt.
  const perServer = useMemo(() => {
    const m = new Map<string, { id: string; server: string; client: string | null; count: number; minutes: number; longest: number; last: number; ongoing: boolean }>();
    for (const i of a.cur) {
      const s = m.get(i.serverId) ?? { id: i.serverId, server: i.server, client: i.client, count: 0, minutes: 0, longest: 0, last: 0, ongoing: false };
      s.count++;
      s.minutes += minutesOf(i);
      s.longest = Math.max(s.longest, minutesOf(i));
      s.last = Math.max(s.last, i.start);
      s.ongoing ||= i.ongoing;
      m.set(i.serverId, s);
    }
    return [...m.values()].sort((x, y) => y.count - x.count || y.minutes - x.minutes);
  }, [a.cur]);
  const bursty = new Set(a.bursts.map((b) => b.serverId));

  const n = a.cur.length;
  const delta = a.prev === null ? null : a.prev === 0 ? (n ? null : 0) : Math.round(((n - a.prev) / a.prev) * 100);

  return (
    <div className="space-y-5">
      <Tooltip tip={tip} />
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            ['7', '7 jours'],
            ['30', '30 jours'],
            ['90', '90 jours'],
            ['180', '180 jours'],
          ]}
        />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setQ('')}
          placeholder="Client, serveur, service, motif…"
          className="w-64"
        />
        <button
          onClick={() => csv(a.events)}
          disabled={!a.events.length}
          className="ml-auto rounded-md border border-line px-2.5 py-1 text-xs text-muted transition hover:text-text disabled:opacity-40"
        >
          Exporter (CSV)
        </button>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Kpi
          value={n}
          label={`arrêt(s) de la GED sur ${d} jours`}
          tone={n ? 'crit' : 'ok'}
          sub={
            a.prev === null ? undefined : (
              <span className={n > a.prev ? 'text-crit' : n < a.prev ? 'text-ok' : ''}>
                {n > a.prev ? '▲' : n < a.prev ? '▼' : '='}{' '}
                {/* Pourcentage seulement sur une base suffisante : « +1100 % » pour 1 arrêt contre 12 ne veut rien dire. */}
                {delta !== null && a.prev >= 5 ? `${delta > 0 ? '+' : ''}${delta} % vs les ${d} jours précédents` : `contre ${a.prev} les ${d} jours précédents`}
              </span>
            )
          }
        />
        <Kpi value={duration(a.downtime)} label="GED indisponible (cumul)" tone={a.downtime ? 'warn' : 'ok'} sub={`${a.affected} serveur(s) touché(s)`} />
        <Kpi
          value={a.avail === null ? '—' : pctFr(a.avail)}
          label="disponibilité moyenne du parc"
          tone={a.avail === null ? 'muted' : a.avail >= 0.999 ? 'ok' : a.avail >= 0.99 ? 'warn' : 'crit'}
          sub="objectif courant : 99,9 %"
        />
        <Kpi
          value={a.med === null ? '—' : duration(a.med)}
          label="durée médiane d’un arrêt"
          tone="text"
          sub={a.longest ? `le plus long : ${duration(minutesOf(a.longest))} (${a.longest.server})` : undefined}
        />
        <Kpi
          value={new Set(a.bursts.map((b) => b.serverId)).size}
          label="serveur(s) avec arrêts répétés"
          tone={a.bursts.length ? 'crit' : 'ok'}
          sub={`${REPEAT_MIN}+ arrêts en ${REPEAT_DAYS} jours`}
        />
      </div>

      <Bursts list={a.bursts} setTip={setTip} />

      <Card title="Calendrier des arrêts" right={<span className="text-xs text-muted">survoler une case pour le détail</span>}>
        <Calendar list={a.cur} days={d} from={a.from} setTip={setTip} bursty={bursty} />
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Heure des arrêts">
          <HourChart list={a.cur} setTip={setTip} />
        </Card>
        <Card title="Motifs" right={<span className="text-xs text-muted">arrêts · durée cumulée</span>}>
          <Motifs list={a.cur} />
        </Card>
      </div>

      {perServer.length > 0 && (
        <Card title="Par serveur" bodyClass="overflow-x-auto">
          <table>
            <thead>
              <tr>
                <th>Serveur</th>
                <th className="text-right">Arrêts</th>
                <th className="text-right">GED indisponible</th>
                <th className="text-right">Plus long</th>
                <th>Dernier arrêt</th>
              </tr>
            </thead>
            <tbody>
              {perServer.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/serveurs/${s.id}`} className="font-medium hover:text-accent">
                      {s.server}
                    </Link>
                    {bursty.has(s.id) && (
                      <span className="ml-2">
                        <Pill tone="crit">répétés</Pill>
                      </span>
                    )}
                    <div className="text-[11px] text-muted">{s.client ?? 'non affecté'}</div>
                  </td>
                  <td className="text-right tabular-nums">{s.count}</td>
                  <td className="text-right tabular-nums">{duration(s.minutes)}</td>
                  <td className="text-right tabular-nums text-muted">{duration(s.longest)}</td>
                  <td className="text-xs text-muted">
                    {dateTime(new Date(s.last).toISOString())} {s.ongoing && <Pill tone="crit">en cours</Pill>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <details className="glass animate-rise rounded-xl">
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">Détail des arrêts ({a.events.length})</summary>
        <div className="overflow-x-auto">
          <table>
            <thead>
              <tr>
                <th>Arrêt</th>
                <th>Serveur</th>
                <th>Service</th>
                <th>Motif</th>
                <th>Reprise</th>
                <th className="text-right">Durée</th>
              </tr>
            </thead>
            <tbody>
              {a.events.map((e) => (
                <tr key={e.id}>
                  <td className="whitespace-nowrap text-xs">{dateTime(e.openedAt)}</td>
                  <td className="max-w-[280px]">
                    <Link to={`/serveurs/${e.serverId}`} className="block truncate font-medium hover:text-accent" title={e.server}>
                      {e.server}
                    </Link>
                    <div className="truncate text-[11px] text-muted">{e.client ?? 'non affecté'}</div>
                  </td>
                  <td>
                    <Pill tone={e.closedAt ? 'muted' : 'crit'}>{SERVICE[e.service] ?? e.service}</Pill>
                  </td>
                  <td className="min-w-[220px] whitespace-normal">
                    {motif(e)}
                    {e.detail && <div className="whitespace-pre-line text-[11px] text-text/75">{e.detail}</div>}
                    <div className="text-[11px] text-muted">
                      État remonté : {e.state}
                      {e.context.length > 0 && <> · {e.context.join(' · ')}</>}
                    </div>
                  </td>
                  <td className="whitespace-nowrap text-xs">
                    {e.closedAt ? (
                      <span className="text-muted">{dateTime(e.closedAt)}</span>
                    ) : (
                      <span className="font-semibold text-crit">toujours arrêté{e.acked ? ' (pris en charge)' : ''}</span>
                    )}
                  </td>
                  <td className="text-right tabular-nums">{duration(e.minutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data && a.events.length === 0 && (
            <p className="py-12 text-center text-muted">{q ? `Aucun arrêt ne correspond à « ${q} ».` : `Aucun arrêt d'Apache, EzGED ou MySQL sur ${days} jours.`}</p>
          )}
        </div>
      </details>
      <p className="text-xs text-muted">
        Un arrêt compte les services d’un même serveur tombés ensemble (à 5 minutes près) comme une seule interruption. Le motif vient des journaux
        Windows ou des alertes ouvertes dans la demi-heure précédente (redémarrage du serveur, écran bleu, disque plein, erreur MariaDB…) ; à défaut,
        c'est l'état remonté par Windows. Disponibilité : temps sans arrêt rapporté au nombre de serveurs suivis. Historique conservé 180 jours.
      </p>
    </div>
  );
}
