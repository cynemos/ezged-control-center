/**
 * Révisions EzGED connues : la version ne se lit pas toujours sur le serveur (pied de page absent des anciennes
 * interfaces, pas de fichiers Python en 3.x). La révision de revision.txt la donne alors.
 * À compléter au fil des révisions identifiées.
 */
const KNOWN: Record<number, { version: string; lastOfBranch?: boolean }> = {
  13469: { version: '3.2', lastOfBranch: true },
};

/** Numéro de révision de revision.txt : « 13469 », ou « 13 (32385) » (numéro entre parenthèses). */
function revisionNumber(rev: string | null | undefined): number | null {
  if (!rev) return null;
  const m = rev.match(/\((\d+)\)/) ?? rev.match(/^\s*(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

/** Version (v3.2) et remarque (« dernière v3.2 ») d'après la révision, si elle est connue. */
export function ezgedFromRevision(rev: string | null | undefined): { version: string; note: string | null } | null {
  const n = revisionNumber(rev);
  const k = n === null ? undefined : KNOWN[n];
  if (!k) return null;
  return { version: `v${k.version}`, note: k.lastOfBranch ? `dernière v${k.version}` : null };
}
