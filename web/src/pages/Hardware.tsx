import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { api, type HardwareInfo, type ServerSummary } from '../api';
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

/** Barres horizontales : une ligne par valeur avec son effectif. Un clic filtre la liste des serveurs. */
function Bars({
  rows,
  tone,
  active,
  onPick,
}: {
  rows: [string, number, string?][];
  tone?: (label: string) => 'crit' | 'warn' | 'ok' | 'muted' | undefined;
  active?: string | null;
  onPick?: (label: string) => void;
}) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  const color = { crit: 'text-crit', warn: 'text-warn', ok: 'text-ok', muted: 'text-muted' };
  return (
    <ul className="space-y-2.5">
      {rows.map(([v, n, note]) => {
        const t = tone?.(v);
        return (
          <li
            key={v}
            className={`-mx-2 cursor-pointer rounded-lg px-2 py-1 text-sm transition hover:bg-white/[0.04] ${active === v ? 'bg-white/[0.06] ring-1 ring-accent/40' : ''}`}
            onClick={() => onPick?.(v)}
            title="Voir les serveurs concernés"
          >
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

function Stat({
  n,
  label,
  tone,
  active,
  onClick,
}: {
  n: number | string;
  label: string;
  tone: 'ok' | 'warn' | 'crit' | 'muted' | 'text';
  active?: boolean;
  onClick?: () => void;
}) {
  const color = { ok: 'text-ok', warn: 'text-warn', crit: 'text-crit', muted: 'text-muted', text: 'text-text' }[tone];
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      title={onClick ? 'Voir les serveurs concernés' : undefined}
      className={`glass animate-rise rounded-xl px-4 py-3 text-left transition enabled:hover:bg-white/[0.04] ${active ? 'ring-1 ring-accent/60' : ''}`}
    >
      <div className={`text-3xl font-bold tabular-nums ${color}`}>{n}</div>
      <div className="text-xs text-muted">{label}</div>
    </button>
  );
}

/** Filtre posé par un clic sur un indicateur ou une barre : clé unique, libellé affiché, test d'un serveur. */
interface Pick {
  key: string;
  label: string;
  test: (s: ServerSummary) => boolean;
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
  const { data, error, reload } = usePoll<ServerSummary[]>('/api/servers', 300_000);
  const [vendor, setVendor] = useState('');
  const [q, setQ] = useState('');
  const [pick, setPick] = useState<Pick | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const risksRef = useRef<HTMLDivElement>(null);
  const { hash } = useLocation();

  // Arrivée depuis le bandeau orange (/materiel#risques) : la section des risques matériels à l'écran.
  useEffect(() => {
    if (hash === '#risques' && data) requestAnimationFrame(() => risksRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }, [hash, Boolean(data)]);

  // « Vu, masquer » : acquitte les alertes du serveur, qui quittent le bandeau orange mais restent ici.
  async function hide(s: ServerSummary) {
    await Promise.all(s.diskAlerts.filter((a) => !a.acked).map((a) => api(`/api/alerts/${a.id}/ack`, { method: 'POST' })));
    await reload();
  }

  // Clic sur un indicateur : filtre la liste et la fait défiler à l'écran ; second clic, filtre retiré.
  function choose(p: Pick) {
    if (pick?.key === p.key) return setPick(null);
    setPick(p);
    setVendor('');
    setQ('');
    requestAnimationFrame(() => listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }
  const ageBy = (c: Age): Pick => ({ key: `age:${c}`, label: AGE_LABEL[c], test: (s) => !s.hardware!.virtual && ageClass(s.hardware!.ageYears) === c });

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

  const diskServers = all.filter((s) => s.diskAlerts?.length).sort((a, b) => a.name.localeCompare(b.name, 'fr'));

  const rows = known
    .filter((s) => !pick || pick.test(s))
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

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <Stat
          n={physical.length}
          label="serveurs physiques"
          tone="text"
          active={pick?.key === 'physical'}
          onClick={() => choose({ key: 'physical', label: 'serveurs physiques', test: (s) => !s.hardware!.virtual })}
        />
        <Stat
          n={virtual.length}
          label="machines virtuelles"
          tone="muted"
          active={pick?.key === 'virtual'}
          onClick={() => choose({ key: 'virtual', label: 'machines virtuelles', test: (s) => s.hardware!.virtual })}
        />
        <Stat
          n={avgAge === null ? '—' : `${avgAge.toFixed(1)} ans`}
          label="âge moyen (physiques)"
          tone="text"
          active={pick?.key === 'dated'}
          onClick={() =>
            choose({ key: 'dated', label: 'serveurs physiques dont l’âge est connu', test: (s) => !s.hardware!.virtual && s.hardware!.ageYears !== null })
          }
        />
        {(['old', 'aging', 'recent'] as const).map((c) => {
          const n = byAge.get(c) ?? 0;
          return (
            <Stat
              key={c}
              n={n}
              label={AGE_LABEL[c]}
              tone={!n ? 'muted' : c === 'old' ? 'crit' : c === 'aging' ? 'warn' : 'ok'}
              active={pick?.key === `age:${c}`}
              onClick={() => choose(ageBy(c))}
            />
          );
        })}
        <Stat
          n={diskServers.length}
          label="risque matériel critique"
          tone={diskServers.length ? 'crit' : 'muted'}
          active={pick?.key === 'disk'}
          onClick={() => choose({ key: 'disk', label: 'risque matériel critique', test: (s) => Boolean(s.diskAlerts?.length) })}
        />
      </div>

      <div ref={risksRef} id="risques" className="scroll-mt-28">
      <Card
        title="Risques matériels"
        right={<span className="text-xs text-muted">panne prédite par SMART, blocs défectueux du journal Système, corruption MariaDB</span>}
      >
        {!diskServers.length ? (
          <p className="text-sm text-ok">{data ? 'Aucun risque matériel critique.' : 'Chargement…'}</p>
        ) : (
          <ul className="divide-y divide-white/[0.06]">
            {diskServers.map((s) => (
              <li key={s.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2.5 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <Link to={`/serveurs/${s.id}`} className="font-medium hover:text-accent">
                    {s.name}
                  </Link>
                  <span className="ml-2 text-xs text-muted">{s.client ?? 'non affecté'}</span>
                  {s.hardware && (
                    <div className="text-xs text-muted">
                      {s.hardware.vendor} {s.hardware.model}
                      {s.hardware.ageYears !== null && !s.hardware.virtual && ` · ${s.hardware.ageYears} ans`}
                      {s.hardware.serial && ` · ${s.hardware.serial}`}
                    </div>
                  )}
                </div>
                <div className="min-w-0 space-y-1 text-sm sm:max-w-[65%] sm:text-right">
                  <ul className="space-y-0.5">
                    {s.diskAlerts.map((a) => (
                      <li key={a.rule} className={`break-words ${a.acked ? 'opacity-60' : ''}`}>
                        <span className="text-crit">{a.message}</span>
                        <span className="ml-2 whitespace-nowrap text-xs text-muted">depuis le {dateOnly(a.openedAt)}</span>
                      </li>
                    ))}
                  </ul>
                  {s.diskAlerts.every((a) => a.acked) ? (
                    <span className="text-xs text-muted">Vu : masqué du bandeau</span>
                  ) : (
                    <button
                      onClick={() => void hide(s)}
                      className="rounded-md border border-line px-2 py-0.5 text-xs text-muted hover:text-text"
                      title="Acquitte ces alertes : elles quittent le bandeau orange et restent ici jusqu'à leur résolution."
                    >
                      Vu, masquer du bandeau
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Card title="Par modèle" right={<span className="text-xs text-muted">{physical.length} physiques</span>}>
          <Bars
            rows={models}
            active={pick?.key.startsWith('model:') ? pick.key.slice(6) : null}
            onPick={(m) => choose({ key: `model:${m}`, label: `modèle ${m}`, test: (s) => !s.hardware!.virtual && s.hardware!.model === m })}
          />
        </Card>
        <Card title="Par année de sortie">
          <Bars
            rows={years.map(([y, n]): [string, number, string?] => [y, n, `${new Date().getFullYear() - Number(y)} ans`])}
            tone={(y) => {
              const a = new Date().getFullYear() - Number(y);
              return a >= OLD_YEARS ? 'crit' : a >= AGING_YEARS ? 'warn' : undefined;
            }}
            active={pick?.key.startsWith('year:') ? pick.key.slice(5) : null}
            onPick={(y) =>
              choose({ key: `year:${y}`, label: `sortis en ${y}`, test: (s) => !s.hardware!.virtual && s.hardware!.ageYears !== null && String(s.hardware!.year) === y })
            }
          />
        </Card>
        <Card title="Par fabricant">
          <Bars
            rows={vendors}
            active={pick?.key.startsWith('vendor:') ? pick.key.slice(7) : null}
            onPick={(v) => choose({ key: `vendor:${v}`, label: `fabricant ${v}`, test: (s) => s.hardware!.vendor === v })}
          />
          {(byAge.get('unknown') ?? 0) > 0 && (
            <p className="mt-3 text-xs text-muted">
              <button type="button" className="underline hover:text-text" onClick={() => choose(ageBy('unknown'))}>
                {byAge.get('unknown')} serveur(s) physique(s) sans âge connu
              </button>{' '}
              (modèle absent du catalogue, BIOS non remonté).
            </p>
          )}
        </Card>
      </div>

      <div ref={listRef} className="flex scroll-mt-4 flex-wrap items-center gap-2">
        {pick && (
          <button
            type="button"
            onClick={() => setPick(null)}
            className="rounded-full bg-accent/15 px-3 py-1 text-xs text-accent ring-1 ring-accent/40 hover:bg-accent/25"
            title="Retirer le filtre"
          >
            {pick.label} ✕
          </button>
        )}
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
                    {s.diskAlerts?.length > 0 && (
                      <div className="mt-0.5" title={s.diskAlerts.map((a) => a.message).join('\n')}>
                        <Pill tone="crit">disque</Pill>
                      </div>
                    )}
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
