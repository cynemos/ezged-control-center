/**
 * Révisions EzGED connues : la version ne se lit pas toujours sur le serveur (pied de page absent des anciennes
 * interfaces, pas de fichiers Python en 3.x). La révision de revision.txt la donne alors.
 * À compléter au fil des révisions identifiées.
 */
const KNOWN: Record<number, string> = {
  13469: '3.2',
};

/** Numéro de révision de revision.txt : « 13469 », ou « 13 (32385) » (numéro entre parenthèses). */
function revisionNumber(rev: string | null | undefined): number | null {
  if (!rev) return null;
  const m = rev.match(/\((\d+)\)/) ?? rev.match(/^\s*(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

/** Version (v3.2) d'après la révision, si elle est connue. */
export function ezgedFromRevision(rev: string | null | undefined): { version: string } | null {
  const n = revisionNumber(rev);
  const v = n === null ? undefined : KNOWN[n];
  return v ? { version: `v${v}` } : null;
}
