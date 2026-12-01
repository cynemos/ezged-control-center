import type { Inventory, Snapshot } from './types.js';

// Windows PowerShell déballe un tableau d'un seul élément : ConvertTo-Json produit alors un objet
// au lieu d'une liste (un seul disque, un seul processus...). On remet ces champs en tableau,
// à la réception d'un rapport comme à la lecture d'un instantané déjà stocké.
function asArray<T>(v: T | T[] | null | undefined): T[] | undefined {
  if (v === null || v === undefined) return undefined;
  return Array.isArray(v) ? v : [v];
}

/**
 * Versions de l'inventaire : texte ou absentes. PowerShell 3/4 sérialise un résultat vide en objet {}
 * (révision EzGED sans revision.txt), ce qui faisait planter la page Versions.
 */
export function normalizeInventory<I extends Inventory | null | undefined>(inv: I): I {
  if (!inv || typeof inv !== 'object') return inv;
  const v = (inv as Inventory).versions as Record<string, unknown> | undefined;
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      const x = v[k];
      if (typeof x === 'number') v[k] = String(x);
      else if (typeof x !== 'string' || !x.trim()) delete v[k];
    }
  }
  const os = (inv as Inventory).os as Record<string, unknown> | undefined;
  if (os && typeof os === 'object') {
    for (const k of Object.keys(os)) if (os[k] !== null && typeof os[k] === 'object') delete os[k];
  }
  return inv;
}

export function normalizeSnapshot<S extends Snapshot | null | undefined>(snap: S): S {
  if (!snap || typeof snap !== 'object') return snap;
  const s = snap as Snapshot;
  if (s.metrics) s.metrics.disks = asArray(s.metrics.disks);
  s.services = asArray(s.services);
  s.processes = asArray(s.processes);
  s.apache = asArray(s.apache);
  s.disksHealth = asArray(s.disksHealth);
  s.serviceEvents = asArray(s.serviceEvents);
  if (s.events) s.events.last = asArray(s.events.last) ?? [];
  if (s.agent) s.agent.errors = asArray(s.agent.errors) ?? [];
  return snap;
}
