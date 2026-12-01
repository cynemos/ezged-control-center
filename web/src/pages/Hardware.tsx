import { useState } from 'react';
import { Link } from 'react-router';
import type { HardwareInfo, ServerSummary } from '../api';
import { Card, PageHeader, Pill } from '../components/ui';
import { usePoll } from '../hooks';

/** Seuils de vétusté, en années depuis la sortie du modèle. */
const OLD_YEARS = 8;
const AGING_YEARS = 5;

type Age = 'old' | 'aging' | 'recent' | 'unknown';
const AGE_LABEL: Record<Age, string> = {
  old: `${OLD_YEARS} ans et plus : à remplacer`,
  aging: `${AGING_YEARS} à ${OLD_YEARS - 1} ans : vieillissant`,
  recent: `moins de ${AGING_YEARS} ans`,
  unknown: 'âge inconnu',
};

const YEAR_SOURCE: Record<NonNullable<HardwareInfo['yearSource']>, string> = {
  modèle: 'Année de sortie du modèle',
  processeur: 'Année de sortie du processeur, plus récent que le modèle',
  BIOS: "Modèle inconnu : année d'après la date du BIOS",
};

function ageClass(a: number | null): Age {
  if (a === null) return 'unknown';
  return a >= OLD_YEARS ? 'old' : a >= AGING_YEARS ? 'aging' : 'recent';
}

function AgePill({ age }: { age: number | null }) {
  const c = ageClass(age);
  if (c === 'unknown') return <span className="text-muted">—</span>;
  return <Pill tone={c === 'old' ? 'crit' : c === 'aging' ? 'warn' : 'ok'}>{age} ans</Pill>;
}

/** Barres horizontales : une ligne par valeur avec son effectif. */
function Bars({ rows, tone }: { rows: [string, number, string?][]; tone?: (label: string) => 'crit' | 'warn' | 'ok' | 'muted' | undefined }) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  const color = { crit: 'text-crit', warn: 'text-warn', ok: 'text-ok', muted: 'text-muted' };
  return (
    <ul className="space-y-2.5">
      {rows.map(([v, n, note]) => {
        const t = tone?.(v);
        return (
          <li key={v} className="text-sm">
            <div className="mb-1 flex items-baseline justify-between gap-3">
              <span className={`min-w-0 break-words ${t ? color[t] : ''}`}>
                {v}
                {note && <span className="ml-1.5 text-xs text-muted">{note}</span>}
              </span>
              <span className="shrink-0 tabular-nums text-muted">{n}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.05]">
              <div className="h-full rounded-full bg-gradient-to-r from-[#3987e5] to-[#5aa6ff]" style={{ width: `${(n / max) * 100}%` }} />
            </div>
          </li>
        );
      })}
      {!rows.length && <li className="text-sm text-muted">Aucune donnée.</li>}
    </ul>
  );
}

function Stat({ n, label, tone }: { n: number | string; label: string; tone: 'ok' | 'warn' | 'crit' | 'muted' | 'text' }) {
  const color = { ok: 'text-ok', warn: 'text-warn', crit: 'text-crit', muted: 'text-muted', text: 'text-text' }[tone];
  return (
    <div className="glass animate-rise rounded-xl px-4 py-3">
      <div className={`text-3xl font-bold tabular-nums ${color}`}>{n}</div>
      <div className="text-xs text-muted">{label}</div>
    </div>
  );
}

function countBy<T>(items: T[], key: (t: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) m.set(key(it), (m.get(key(it)) ?? 0) + 1);
  return m;
}

const dateOnly = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString('fr-FR') : '—');

// Fiche garantie Dell : date d'expédition exacte et fin de garantie, d'après le Service Tag.
const dellLink = (tag: string) => `https://www.dell.com/support/home/fr-fr/product-support/servicetag/${encodeURIComponent(tag)}/overview`;

/** Page Matériel : vétusté du parc, nombre de serveurs par fabricant, modèle et âge. */
export default function Hardware() {
  const { data, error } = usePoll<ServerSummary[]>('/api/servers', 300_000);
  const [vendor, setVendor] = useState('');
  const [q, setQ] = useState('');

  const all = data ?? [];
  const known = all.filter((s) => s.hardware);
  const physical = known.filter((s) => !s.hardware!.virtual);
  const virtual = known.filter((s) => s.hardware!.virtual);
  const dated = physical.filter((s) => s.hardware!.ageYears !== null);
  const avgAge = dated.length ? dated.reduce((a, s) => a + s.hardware!.ageYears!, 0) / dated.length : null;
  const byAge = countBy(physical, (s) => ageClass(s.hardware!.ageYears));

  const vendors = [...countBy(known, (s) => s.hardware!.vendor).entries()].sort((a, b) => b[1] - a[1]);
  // Par modèle : le plus répandu d'abord, avec le fabricant et l'année (ou la plage d'années, selon le processeur).
  const models = [...countBy(physical, (s) => s.hardware!.model).entries()]
    .map(([m, n]): [string, number, string?] => {
      const hs = physical.filter((s) => s.hardware!.model === m).map((s) => s.hardware!);
      const ys = hs.map((h) => h.year).filter((y): y is number => y !== null);
      const span = !ys.length ? '' : Math.min(...ys) === Math.max(...ys) ? ` · ${ys[0]}` : ` · ${Math.min(...ys)}–${Math.max(...ys)}`;
      return [m, n, `${hs[0].vendor}${span}`];
    })
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const years = [...countBy(dated, (s) => String(s.hardware!.year)).entries()].sort((a, b) => Number(a[0]) - Number(b[0]));

  const rows = known
    .filter((s) => !vendor || s.hardware!.vendor === vendor)
    .filter((s) => {
      const t = q.trim().toLowerCase();
      return !t || [s.name, s.client ?? '', s.hardware!.model, s.hardware!.serial ?? '', s.hardware!.cpuName ?? ''].some((v) => v.toLowerCase().includes(t));
    })
    .sort(
      (a, b) =>
        Number(a.hardware!.virtual) - Number(b.hardware!.virtual) ||
        (b.hardware!.ageYears ?? -1) - (a.hardware!.ageYears ?? -1) ||
        a.name.localeCompare(b.name, 'fr'),
    );
  const noBios = physical.filter((s) => !s.hardware!.biosDate && !s.hardware!.serial).length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Matériel"
        subtitle={
          <>
            Âge estimé d'après l'année de sortie du modèle ou de son processeur (la plus récente ; à défaut, la date du BIOS) : un serveur a souvent été acheté un ou deux ans après. La
            date exacte se lit sur le site du fabricant avec le numéro de série.
          </>
        }
      />
      {error && <p className="text-crit">{error}</p>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat n={physical.length} label="serveurs physiques" tone="text" />
        <Stat n={virtual.length} label="machines virtuelles" tone="muted" />
        <Stat n={avgAge === null ? '—' : `${avgAge.toFixed(1)} ans`} label="âge moyen (physiques)" tone="text" />
        <Stat n={byAge.get('old') ?? 0} label={AGE_LABEL.old} tone={(byAge.get('old') ?? 0) ? 'crit' : 'muted'} />
        <Stat n={byAge.get('aging') ?? 0} label={AGE_LABEL.aging} tone={(byAge.get('aging') ?? 0) ? 'warn' : 'muted'} />
        <Stat n={byAge.get('recent') ?? 0} label={AGE_LABEL.recent} tone={(byAge.get('recent') ?? 0) ? 'ok' : 'muted'} />
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Card title="Par modèle" right={<span className="text-xs text-muted">{physical.length} physiques</span>}>
          <Bars rows={models} />
        </Card>
        <Card title="Par année de sortie">
          <Bars
            rows={years.map(([y, n]): [string, number, string?] => [y, n, `${new Date().getFullYear() - Number(y)} ans`])}
            tone={(y) => {
              const a = new Date().getFullYear() - Number(y);
              return a >= OLD_YEARS ? 'crit' : a >= AGING_YEARS ? 'warn' : undefined;
            }}
          />
        </Card>
        <Card title="Par fabricant">
          <Bars rows={vendors} />
          {(byAge.get('unknown') ?? 0) > 0 && (
            <p className="mt-3 text-xs text-muted">{byAge.get('unknown')} serveur(s) physique(s) sans âge connu (modèle absent du catalogue, BIOS non remonté).</p>
          )}
        </Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input placeholder="Rechercher serveur, client, modèle, n° de série…" value={q} onChange={(e) => setQ(e.target.value)} className="w-80 max-w-full" />
        <select value={vendor} onChange={(e) => setVendor(e.target.value)}>
          <option value="">Tous les fabricants</option>
          {vendors.map(([v]) => (
            <option key={v}>{v}</option>
          ))}
        </select>
        <span className="text-xs text-muted">
          {rows.length} / {known.length}
        </span>
        {noBios > 0 && (
          <span className="text-xs text-muted">
            · numéro de série et BIOS remontés à partir de l'agent 0.4.8 ({noBios} serveur(s) en attente)
          </span>
        )}
      </div>

      <div className="glass animate-rise overflow-x-auto rounded-xl">
        <table>
          <thead>
            <tr>
              <th>Serveur</th>
              <th>Fabricant</th>
              <th>Modèle</th>
              <th>Année</th>
              <th>Âge</th>
              <th>Processeur</th>
              <th>Cœurs</th>
              <th>RAM</th>
              <th>N° de série</th>
              <th>BIOS</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const h = s.hardware!;
              return (
                <tr key={s.id} className="group">
                  <td className="max-w-[260px]">
                    <Link to={`/serveurs/${s.id}`} className="block truncate font-medium transition group-hover:text-accent" title={s.name}>
                      {s.name}
                    </Link>
                    <div className="truncate text-[11px] text-muted">{s.client ?? 'non affecté'}</div>
                  </td>
                  <td>{h.vendor}</td>
                  <td className="whitespace-nowrap">
                    {h.model}
                    {h.virtual && <span className="ml-1.5 text-[11px] text-muted">VM</span>}
                  </td>
                  <td className="tabular-nums" title={h.yearSource ? YEAR_SOURCE[h.yearSource] : undefined}>
                    {h.year ?? <span className="text-muted">—</span>}
                    {h.yearSource && h.yearSource !== 'modèle' && <span className="ml-1 text-[11px] text-muted">{h.yearSource === 'BIOS' ? 'BIOS' : 'CPU'}</span>}
                  </td>
                  <td>{h.virtual ? <span className="text-muted">—</span> : <AgePill age={h.ageYears} />}</td>
                  <td className="max-w-[240px] truncate text-xs text-muted" title={h.cpuName ?? undefined}>
                    {h.cpuName ?? '—'}
                    {(h.sockets ?? 1) > 1 && ` × ${h.sockets}`}
                  </td>
                  <td className="tabular-nums">{h.cores ?? '—'}</td>
                  <td className="tabular-nums">{h.memGB === null ? '—' : `${h.memGB} Go`}</td>
                  <td className="font-mono text-xs">
                    {!h.serial ? (
                      <span className="text-muted">—</span>
                    ) : h.vendor === 'Dell' ? (
                      <a href={dellLink(h.serial)} target="_blank" rel="noreferrer" className="text-accent hover:underline" title="Garantie et date d'expédition sur le site Dell">
                        {h.serial}
                      </a>
                    ) : (
                      h.serial
                    )}
                  </td>
                  <td className="whitespace-nowrap text-xs text-muted">
                    {h.biosVersion ?? '—'}
                    {h.biosDate && <div>{dateOnly(h.biosDate)}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && <p className="py-10 text-center text-muted">{data ? 'Aucun serveur ne correspond.' : 'Chargement…'}</p>}
      </div>
    </div>
  );
}
