import { useMemo, useState } from "react";
import { Link } from "react-router";
import { Pill, Segmented } from "../components/ui";
import { dateTime } from "../format";
import { usePoll } from "../hooks";

interface OutageEvent {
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
}

const SERVICE: Record<string, string> = {
  "Apache2.4": "Apache",
  EzGED: "EzGED",
  MySQL: "MySQL",
};
const STATE: Record<string, string> = {
  Stopped: "service arrêté",
  StartPending: "démarrage bloqué",
  StopPending: "arrêt bloqué",
  Paused: "service en pause",
  NotFound: "service introuvable",
};

/** Motif lisible : la cause probable tirée des alertes voisines, sinon l'état du service. */
function motif(e: OutageEvent): string {
  const has = (re: RegExp) => e.context.some((c) => re.test(c));
  if (has(/BugCheck/i)) return "Écran bleu du serveur";
  if (has(/Arrêt inattendu/i)) return "Arrêt inattendu du serveur";
  if (has(/Aucun rapport de l'agent/i)) return "Serveur arrêté ou redémarré";
  if (has(/^Disque .* plein|disque plein/i)) return "Disque plein";
  if (has(/MariaDB/i)) return "Erreur MariaDB";
  if (has(/Erreurs disque|NTFS/i)) return "Erreurs disque";
  if (has(/Mémoire/i)) return "Mémoire saturée";
  const s = STATE[e.state] ?? e.state;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function duration(min: number): string {
  if (min < 60) return `${min} min`;
  if (min < 48 * 60)
    return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
  return `${Math.floor(min / 1440)} j ${Math.round((min % 1440) / 60)} h`;
}

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function csv(rows: OutageEvent[]) {
  const cell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    [
      "Client",
      "Serveur",
      "Service",
      "Motif",
      "État",
      "Arrêt",
      "Reprise",
      "Durée (min)",
      "Contexte",
    ],
    ...rows.map((e) => [
      e.client ?? "",
      e.server,
      SERVICE[e.service] ?? e.service,
      motif(e),
      e.state,
      dateTime(e.openedAt),
      e.closedAt ? dateTime(e.closedAt) : "en cours",
      e.minutes,
      e.context.join(" | "),
    ]),
  ];
  const blob = new Blob(
    ["﻿" + lines.map((l) => l.map(cell).join(";")).join("\r\n")],
    { type: "text/csv;charset=utf-8" },
  );
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `arrets-ged-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Onglet « Arrêts GED » de la page Alertes : historique des arrêts d'Apache, EzGED et MySQL. */
export default function OutageHistory() {
  const [days, setDays] = useState<"7" | "30" | "90" | "180">("30");
  const [q, setQ] = useState("");
  const { data } = usePoll<OutageEvent[]>(
    `/api/outages/history?days=${days}`,
    60_000,
  );

  const rows = useMemo(() => {
    const f = fold(q.trim());
    return (data ?? []).filter(
      (e) =>
        !f ||
        fold(`${e.client ?? ""} ${e.server} ${e.service} ${motif(e)}`).includes(
          f,
        ),
    );
  }, [data, q]);

  // Récapitulatif par serveur : nombre d'arrêts et durée cumulée (services arrêtés en même temps comptés une fois).
  const perServer = useMemo(() => {
    const m = new Map<
      string,
      {
        id: string;
        server: string;
        client: string | null;
        count: number;
        minutes: number;
        last: string;
        ongoing: boolean;
      }
    >();
    for (const e of rows) {
      const s = m.get(e.serverId) ?? {
        id: e.serverId,
        server: e.server,
        client: e.client,
        count: 0,
        minutes: 0,
        last: e.openedAt,
        ongoing: false,
      };
      s.count++;
      if (e.openedAt > s.last) s.last = e.openedAt;
      if (!e.closedAt) s.ongoing = true;
      m.set(e.serverId, s);
    }
    for (const s of m.values()) {
      const spans = rows
        .filter((e) => e.serverId === s.id)
        .map(
          (e) =>
            [
              new Date(e.openedAt).getTime(),
              e.closedAt ? new Date(e.closedAt).getTime() : Date.now(),
            ] as const,
        )
        .sort((a, b) => a[0] - b[0]);
      let total = 0;
      let [start, end] = spans[0] ?? [0, 0];
      for (const [a, b] of spans.slice(1)) {
        if (a <= end) end = Math.max(end, b);
        else {
          total += end - start;
          [start, end] = [a, b];
        }
      }
      total += end - start;
      s.minutes = Math.round(total / 60_000);
    }
    return [...m.values()].sort((a, b) => b.minutes - a.minutes);
  }, [rows]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            ["7", "7 jours"],
            ["30", "30 jours"],
            ["90", "90 jours"],
            ["180", "180 jours"],
          ]}
        />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setQ("")}
          placeholder="Client, serveur, service, motif…"
          className="w-64"
        />
        <span className="text-xs text-muted">
          {rows.length} arrêt{rows.length > 1 ? "s" : ""} sur {perServer.length}{" "}
          serveur{perServer.length > 1 ? "s" : ""}
        </span>
        <button
          onClick={() => csv(rows)}
          disabled={!rows.length}
          className="ml-auto rounded-md border border-line px-2.5 py-1 text-xs text-muted transition hover:text-text disabled:opacity-40"
        >
          Exporter (CSV)
        </button>
      </div>

      {perServer.length > 0 && (
        <div className="glass animate-rise overflow-x-auto rounded-xl">
          <table>
            <thead>
              <tr>
                <th>Serveur</th>
                <th className="text-right">Arrêts</th>
                <th className="text-right">GED indisponible</th>
                <th>Dernier arrêt</th>
              </tr>
            </thead>
            <tbody>
              {perServer.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link
                      to={`/serveurs/${s.id}`}
                      className="font-medium hover:text-accent"
                    >
                      {s.server}
                    </Link>
                    <div className="text-[11px] text-muted">
                      {s.client ?? "non affecté"}
                    </div>
                  </td>
                  <td className="text-right tabular-nums">{s.count}</td>
                  <td className="text-right tabular-nums">
                    {duration(s.minutes)}
                  </td>
                  <td className="text-xs text-muted">
                    {dateTime(s.last)}{" "}
                    {s.ongoing && <Pill tone="crit">en cours</Pill>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="glass animate-rise overflow-x-auto rounded-xl">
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
            {rows.map((e) => (
              <tr key={e.id}>
                <td className="whitespace-nowrap text-xs">
                  {dateTime(e.openedAt)}
                </td>
                <td className="max-w-[280px]">
                  <Link
                    to={`/serveurs/${e.serverId}`}
                    className="block truncate font-medium hover:text-accent"
                    title={e.server}
                  >
                    {e.server}
                  </Link>
                  <div className="truncate text-[11px] text-muted">
                    {e.client ?? "non affecté"}
                  </div>
                </td>
                <td>
                  <Pill tone={e.closedAt ? "muted" : "crit"}>
                    {SERVICE[e.service] ?? e.service}
                  </Pill>
                </td>
                <td className="min-w-[220px] whitespace-normal">
                  {motif(e)}
                  <div className="text-[11px] text-muted">
                    État remonté : {e.state}
                    {e.context.length > 0 && <> · {e.context.join(" · ")}</>}
                  </div>
                </td>
                <td className="whitespace-nowrap text-xs">
                  {e.closedAt ? (
                    <span className="text-muted">{dateTime(e.closedAt)}</span>
                  ) : (
                    <span className="font-semibold text-crit">
                      toujours arrêté{e.acked ? " (pris en charge)" : ""}
                    </span>
                  )}
                </td>
                <td className="text-right tabular-nums">
                  {duration(e.minutes)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && rows.length === 0 && (
          <p className="py-12 text-center text-muted">
            {q
              ? `Aucun arrêt ne correspond à « ${q} ».`
              : `Aucun arrêt d'Apache, EzGED ou MySQL sur ${days} jours.`}
          </p>
        )}
      </div>
      <p className="text-xs text-muted">
        Le motif est déduit des alertes ouvertes dans la demi-heure précédant
        l'arrêt (redémarrage du serveur, écran bleu, disque plein, erreur
        MariaDB…) ; à défaut, c'est l'état remonté par Windows. Historique
        conservé 180 jours.
      </p>
    </div>
  );
}
