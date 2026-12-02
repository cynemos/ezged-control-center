import { type ReactNode, type RefObject, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { ServerSummary } from '../api';
import { Card, PageHeader, Pill, StatusBadge } from '../components/ui';
import { ago, hours } from '../format';
import { usePoll } from '../hooks';

const COLS = [
  ['ezged', 'EzGED'],
  ['apache', 'Apache'],
  ['php', 'PHP'],
  ['mariadb', 'MariaDB'],
] as const;

type Key = (typeof COLS)[number][0];

/** Compare deux versions "13 (32385)", "2.4.63", "10.11.5-MariaDB" en extrayant les nombres. */
function cmpVersion(a: string, b: string): number {
  const na = a.match(/\d+/g)?.map(Number) ?? [];
  const nb = b.match(/\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** EzGED se compare par version (v3.5, v4.2) ; la révision n'est affichée qu'en complément. */
function cmpComponent(_k: Key, a: string, b: string): number {
  return cmpVersion(a, b);
}

/** Version Windows lisible (24H2, 22H2) ; les anciens systèmes ne remontent que « 10.0.17763 ». */
function displayVersion(v: string | null | undefined): string | null {
  return v && /^\d{2}H\d$/i.test(v) ? v.toUpperCase() : null;
}

/** Dernière mise à jour Windows au-delà de ce délai : signalée en orange. */
const STALE_UPDATE_DAYS = 45;
/** Fin de support à moins de ce délai : signalée en orange. */
const SUPPORT_WARN_DAYS = 365;

function daysSince(iso: string | null | undefined): number | null {
  return iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000) : null;
}

function dateOnly(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleDateString('fr-FR') : '—';
}

type Support = 'expired' | 'soon' | 'ok' | 'unknown';

function support(s: ServerSummary): Support {
  const d = s.os?.supportDaysLeft;
  if (d === null || d === undefined) return 'unknown';
  if (d < 0) return 'expired';
  if (d < SUPPORT_WARN_DAYS) return 'soon';
  return 'ok';
}

/** Filtre posé par un clic sur une barre ou un compteur : clé unique, libellé affiché, test d'un serveur. */
interface Pick {
  key: string;
  label: string;
  test: (s: ServerSummary) => boolean;
}

/** Filtre actif d'un tableau : un clic sur le même critère le retire ; sinon le tableau défile à l'écran. */
function usePick(ref: RefObject<HTMLDivElement | null>) {
  const [pick, setPick] = useState<Pick | null>(null);
  const choose = (p: Pick) => {
    if (pick?.key === p.key) return setPick(null);
    setPick(p);
    requestAnimationFrame(() => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };
  return { pick, setPick, choose };
}

/** Pastille du filtre actif, au-dessus du tableau filtré. */
function PickBar({ pick, onClear, total, shown, children }: { pick: Pick | null; onClear: () => void; total: number; shown: number; children?: ReactNode }) {
  if (!pick && !children) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      {pick && (
        <>
          <button
            type="button"
            onClick={onClear}
            className="rounded-full bg-accent/15 px-3 py-1 text-xs text-accent ring-1 ring-accent/40 hover:bg-accent/25"
            title="Retirer le filtre"
          >
            {pick.label} ✕
          </button>
          <span className="text-xs text-muted">
            {shown} / {total}
          </span>
        </>
      )}
    </div>
  );
}

/** Barres horizontales : une ligne par valeur, la plus fréquente ou la plus récente en premier. Un clic filtre le tableau. */
function Bars({
  rows,
  warnIf,
  active,
  onPick,
}: {
  rows: [string, number][];
  warnIf?: (v: string) => boolean;
  active?: string | null;
  onPick?: (v: string) => void;
}) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  return (
    <ul className="space-y-2.5">
      {rows.map(([v, n]) => (
        <li
          key={v}
          className={`-mx-2 cursor-pointer rounded-lg px-2 py-1 text-sm transition hover:bg-white/[0.04] ${active === v ? 'bg-white/[0.06] ring-1 ring-accent/40' : ''}`}
          onClick={() => onPick?.(v)}
          title="Voir les serveurs concernés"
        >
          <div className="mb-1 flex items-baseline justify-between gap-3">
            <span className={`min-w-0 break-words tabular-nums ${v === 'inconnue' ? 'text-muted' : warnIf?.(v) ? 'text-warn' : ''}`}>
              {v}
            </span>
            <span className="shrink-0 tabular-nums text-muted">{n}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.05]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#3987e5] to-[#5aa6ff]"
              style={{ width: `${(n / max) * 100}%`, boxShadow: '0 0 10px rgb(57 135 229 / 0.6)' }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

function count(values: (string | null)[]): Map<string, number> {
  const m = new Map<string, number>();
  values.forEach((v) => m.set(v ?? 'inconnue', (m.get(v ?? 'inconnue') ?? 0) + 1));
  return m;
}

/** Répartition d'un composant : une barre par version, la plus récente en premier. */
function Distribution({
  k,
  label,
  values,
  latest,
  pick,
  choose,
}: {
  k: Key;
  label: string;
  values: (string | null)[];
  latest?: string;
  pick: Pick | null;
  choose: (p: Pick) => void;
}) {
  const cmp = (a: string, b: string) => cmpComponent(k, a, b);
  const rows = [...count(values).entries()].sort((a, b) => (a[0] === 'inconnue' ? 1 : b[0] === 'inconnue' ? -1 : cmp(b[0], a[0])));
  const upToDate = latest ? values.filter((v) => v && cmp(v, latest) >= 0).length : 0;
  return (
    <Card
      title={label}
      right={
        latest && (
          <button
            type="button"
            className="text-xs text-muted hover:text-text"
            title="Voir les serveurs qui ne sont pas à jour"
            onClick={() =>
              choose({
                key: `${k}:old`,
                label: `${label} pas à jour (< ${latest})`,
                test: (s) => !s.versions[k] || cmp(s.versions[k]!, latest) < 0,
              })
            }
          >
            <b className={upToDate === values.length ? 'text-ok' : 'text-warn'}>{upToDate}</b> / {values.length} à jour
          </button>
        )
      }
    >
      <Bars
        rows={rows}
        warnIf={(v) => !!latest && cmp(v, latest) < 0}
        active={pick?.key.startsWith(`${k}=`) ? pick.key.slice(k.length + 1) : null}
        onPick={(v) => choose({ key: `${k}=${v}`, label: `${label} ${v}`, test: (s) => (s.versions[k] ?? 'inconnue') === v })}
      />
    </Card>
  );
}

/** Compteur cliquable de la synthèse système : filtre le tableau des systèmes. */
function Stat({ n, label, tone, active, onClick }: { n: number; label: string; tone: 'ok' | 'warn' | 'crit' | 'muted'; active?: boolean; onClick?: () => void }) {
  const color = { ok: 'text-ok', warn: 'text-warn', crit: 'text-crit', muted: 'text-muted' }[tone];
  return (
    <button
      type="button"
      onClick={onClick}
      title="Voir les serveurs concernés"
      className={`rounded-lg border border-white/[0.05] bg-black/20 px-3 py-2 text-left transition hover:bg-white/[0.04] ${active ? 'ring-1 ring-accent/60' : ''}`}
    >
      <div className={`text-2xl font-bold tabular-nums ${n ? color : 'text-muted'}`}>{n}</div>
      <div className="text-xs text-muted">{label}</div>
    </button>
  );
}

function SupportCell({ s }: { s: ServerSummary }) {
  const st = support(s);
  if (st === 'unknown') return <span className="text-muted">{s.os ? 'non référencée' : '—'}</span>;
  const d = s.os!.supportDaysLeft!;
  return (
    <span className="inline-flex items-center gap-2">
      <span className="tabular-nums">{dateOnly(s.os!.endOfSupport)}</span>
      {st === 'expired' && <Pill tone="crit">dépassée</Pill>}
      {st === 'soon' && <Pill tone="warn">dans {d} j</Pill>}
    </span>
  );
}

const releaseOf = (s: ServerSummary) =>
  s.os ? [displayVersion(s.os.version), `build ${s.os.build?.split('.')[0] ?? '?'}`].filter(Boolean).join(' · ') : 'inconnue';

function OsSection({ servers }: { servers: ServerSummary[] }) {
  const tableRef = useRef<HTMLDivElement>(null);
  const { pick, setPick, choose } = usePick(tableRef);
  const withOs = servers.filter((s) => s.os);
  const editions = [...count(servers.map((s) => s.os?.caption ?? null)).entries()].sort((a, b) => b[1] - a[1]);
  const releases = [
    ...count(
      servers.map((s) => (s.os ? releaseOf(s) : null)),
    ).entries(),
  ].sort((a, b) =>
    a[0] === 'inconnue'
      ? 1
      : b[0] === 'inconnue'
        ? -1
        : Number(b[0].match(/build (\d+)/)?.[1] ?? 0) - Number(a[0].match(/build (\d+)/)?.[1] ?? 0),
  );
  const sup = { expired: 0, soon: 0, ok: 0, unknown: 0 };
  servers.forEach((s) => sup[support(s)]++);
  const pending = servers.filter((s) => (s.windowsUpdatesPending ?? 0) > 0).length;
  const stale = withOs.filter((s) => (daysSince(s.os!.lastUpdateAt) ?? 0) > STALE_UPDATE_DAYS).length;
  const reboot = servers.filter((s) => s.pendingReboot).length;

  // Ordre du tableau : fin de support la plus proche d'abord, puis nom.
  const rows = servers.filter((s) => !pick || pick.test(s)).sort(
    (a, b) => (a.os?.supportDaysLeft ?? Infinity) - (b.os?.supportDaysLeft ?? Infinity) || a.name.localeCompare(b.name, 'fr'),
  );

  return (
    <section className="space-y-4">
      <h2 className="flex items-center gap-2 pt-2 text-lg font-semibold tracking-tight">
        Systèmes d'exploitation
        <span className="text-sm font-normal text-muted">{withOs.length} serveur(s) inventorié(s)</span>
      </h2>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Card title="Éditions">
          <Bars
            rows={editions}
            active={pick?.key.startsWith('edition=') ? pick.key.slice(8) : null}
            onPick={(v) => choose({ key: `edition=${v}`, label: v, test: (s) => (s.os?.caption ?? 'inconnue') === v })}
          />
        </Card>
        <Card title="Versions et builds">
          <Bars
            rows={releases}
            active={pick?.key.startsWith('release=') ? pick.key.slice(8) : null}
            onPick={(v) => choose({ key: `release=${v}`, label: v, test: (s) => releaseOf(s) === v })}
          />
        </Card>
        <Card title="Support Microsoft">
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ['expired', 'hors support', 'crit'],
                ['soon', 'fin < 12 mois', 'warn'],
                ['ok', 'supportés', 'ok'],
                ['unknown', 'non référencés', 'muted'],
              ] as const
            ).map(([k, label, tone]) => (
              <Stat
                key={k}
                n={sup[k]}
                label={label}
                tone={tone}
                active={pick?.key === `support=${k}`}
                onClick={() => choose({ key: `support=${k}`, label: `support : ${label}`, test: (s) => support(s) === k })}
              />
            ))}
          </div>
        </Card>
        <Card title="Mises à jour Windows">
          <div className="grid grid-cols-2 gap-2">
            <Stat
              n={pending}
              label="MAJ en attente"
              tone="warn"
              active={pick?.key === 'upd:pending'}
              onClick={() => choose({ key: 'upd:pending', label: 'MAJ Windows en attente', test: (s) => (s.windowsUpdatesPending ?? 0) > 0 })}
            />
            <Stat
              n={stale}
              label={`sans MAJ > ${STALE_UPDATE_DAYS} j`}
              tone="warn"
              active={pick?.key === 'upd:stale'}
              onClick={() =>
                choose({ key: 'upd:stale', label: `sans MAJ depuis ${STALE_UPDATE_DAYS} j`, test: (s) => Boolean(s.os) && (daysSince(s.os!.lastUpdateAt) ?? 0) > STALE_UPDATE_DAYS })
              }
            />
            <Stat
              n={reboot}
              label="redémarrage requis"
              tone="warn"
              active={pick?.key === 'upd:reboot'}
              onClick={() => choose({ key: 'upd:reboot', label: 'redémarrage requis', test: (s) => s.pendingReboot })}
            />
            <Stat
              n={servers.length - withOs.length}
              label="sans inventaire"
              tone="muted"
              active={pick?.key === 'upd:noinv'}
              onClick={() => choose({ key: 'upd:noinv', label: 'sans inventaire', test: (s) => !s.os })}
            />
          </div>
        </Card>
      </div>

      <div ref={tableRef} className="scroll-mt-4">
        <PickBar pick={pick} onClear={() => setPick(null)} total={servers.length} shown={rows.length} />
      </div>

      <div className="glass animate-rise overflow-x-auto rounded-xl">
        <table>
          <thead>
            <tr>
              <th>Serveur</th>
              <th>Édition</th>
              <th>Version</th>
              <th>Build</th>
              <th>Fin de support</th>
              <th>Installé le</th>
              <th>Dernière MAJ</th>
              <th>MAJ en attente</th>
              <th>Démarré</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const lastUpd = daysSince(s.os?.lastUpdateAt);
              return (
                <tr key={s.id} className="group">
                  <td className="max-w-[260px]">
                    <Link to={`/serveurs/${s.id}`} className="block truncate font-medium transition group-hover:text-accent" title={s.name}>
                      {s.name}
                    </Link>
                    <div className="truncate text-[11px] text-muted">{s.client ?? 'non affecté'}</div>
                  </td>
                  <td>{s.os?.caption ?? <span className="text-muted">—</span>}</td>
                  <td className="tabular-nums">{displayVersion(s.os?.version) ?? <span className="text-muted">—</span>}</td>
                  <td className="tabular-nums text-muted">{s.os?.build ?? '—'}</td>
                  <td>
                    <SupportCell s={s} />
                  </td>
                  <td className="tabular-nums text-muted">{dateOnly(s.os?.installDate)}</td>
                  <td
                    className={`tabular-nums ${lastUpd !== null && lastUpd > STALE_UPDATE_DAYS ? 'text-warn' : ''}`}
                    title={dateOnly(s.os?.lastUpdateAt)}
                  >
                    {s.os?.lastUpdateAt ? ago(s.os.lastUpdateAt) : <span className="text-muted">—</span>}
                  </td>
                  <td className={`tabular-nums ${s.windowsUpdatesPending ? 'text-warn' : 'text-muted'}`}>
                    {s.windowsUpdatesPending ?? '—'}
                  </td>
                  <td className="tabular-nums">
                    {s.uptimeHours === null ? '—' : `il y a ${hours(s.uptimeHours)}`}
                    {s.pendingReboot && <div className="text-[11px] text-warn">redémarrage requis</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && <p className="py-8 text-center text-sm text-muted">Aucun serveur ne correspond.</p>}
      </div>
    </section>
  );
}

export default function Versions() {
  const { data } = usePoll<ServerSummary[]>('/api/servers', 120_000);
  const servers = data ?? [];
  const tableRef = useRef<HTMLDivElement>(null);
  const { pick, setPick, choose } = usePick(tableRef);
  const shown = servers.filter((s) => !pick || pick.test(s));

  // Version la plus récente observée sur le parc, par composant.
  const latest = useMemo(() => {
    const out: Partial<Record<Key, string>> = {};
    for (const [k] of COLS) {
      const vals = servers.map((s) => s.versions[k]).filter(Boolean) as string[];
      if (vals.length) out[k] = vals.sort((a, b) => cmpComponent(k, a, b)).at(-1);
    }
    return out;
  }, [servers]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Versions"
        subtitle={
          <>
            En <span className="text-warn">orange</span> : version inférieure à la plus récente observée sur le parc, ou point à surveiller.
          </>
        }
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {COLS.map(([k, label]) => (
          <Distribution key={k} k={k} label={label} values={servers.map((s) => s.versions[k])} latest={latest[k]} pick={pick} choose={choose} />
        ))}
      </div>

      <div ref={tableRef} className="scroll-mt-4">
        <PickBar pick={pick} onClear={() => setPick(null)} total={servers.length} shown={shown.length} />
      </div>

      <div className="glass animate-rise overflow-x-auto rounded-xl">
        <table>
          <thead>
            <tr>
              <th>État</th>
              <th>Serveur</th>
              {COLS.map(([, label]) => (
                <th key={label}>{label}</th>
              ))}
              <th>Agent</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.id} className="group">
                <td>
                  <StatusBadge status={s.status} />
                </td>
                <td className="max-w-[320px]">
                  <Link to={`/serveurs/${s.id}`} className="block truncate font-medium transition group-hover:text-accent" title={s.name}>
                    {s.name}
                  </Link>
                  <div className="truncate text-[11px] text-muted">{s.client ?? 'non affecté'}</div>
                </td>
                {COLS.map(([k]) => {
                  const v = s.versions[k];
                  const old = v && latest[k] && cmpComponent(k, v, latest[k]!) < 0;
                  return (
                    <td key={k} className="tabular-nums">
                      {!v ? (
                        <span className="text-muted">—</span>
                      ) : (
                        <span
                          className={`rounded-md px-1.5 py-0.5 ${old ? 'bg-warn/12 text-warn' : ''}`}
                          title={old ? `Plus récente sur le parc : ${latest[k]}` : undefined}
                        >
                          {v}
                        </span>
                      )}
                      {k === 'ezged' && s.versions.ezgedRevision && (
                        <div className="mt-0.5 text-[11px] text-muted">
                          rév. {s.versions.ezgedRevision}
                          {s.versions.ezgedNote && <span className="text-ok"> · {s.versions.ezgedNote}</span>}
                        </div>
                      )}
                    </td>
                  );
                })}
                <td className="tabular-nums text-muted">{s.agentVersion ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && !shown.length && <p className="py-8 text-center text-sm text-muted">Aucun serveur ne correspond.</p>}
      </div>

      <OsSection servers={servers} />
    </div>
  );
}
