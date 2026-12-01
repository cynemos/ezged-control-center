import type { Inventory } from './types.js';

/**
 * Âge estimé du matériel : année de sortie du modèle (catalogue ci-dessous), à défaut date du BIOS.
 * L'année de sortie est une borne basse : un serveur a pu être acheté un ou deux ans plus tard.
 * Le numéro de série (Service Tag Dell) donne la date d'expédition exacte sur le site du fabricant.
 */

// Modèles du parc et apparentés : [motif, nom lisible, année de sortie]. Le premier motif qui correspond gagne.
const CATALOG: [RegExp, string | null, number][] = [
  // Dell PowerEdge tour et rack. Les anciennes générations d'abord (840, 2900...).
  [/PowerEdge\s+(800|830|850)\b/i, null, 2005],
  [/PowerEdge\s+(840|860|1900|1950|2900|2950)\b/i, null, 2006],
  [/PowerEdge\s+(T100|T105|T300|R200|R300|R805|R900|T605)\b/i, null, 2008],
  [/PowerEdge\s+T110\s+II\b/i, null, 2011],
  [/PowerEdge\s+T20\b/i, null, 2014],
  [/PowerEdge\s+T30\b/i, null, 2016],
  [/PowerEdge\s+T40\b/i, null, 2019],
  [/PowerEdge\s+[TR]\d10\b/i, null, 2009],
  [/PowerEdge\s+[TR]\d20\b/i, null, 2012],
  [/PowerEdge\s+[TR]\d30\b/i, null, 2015],
  [/PowerEdge\s+[TR]\d40\b/i, null, 2018],
  [/PowerEdge\s+[TR]\d50\b/i, null, 2021],
  [/PowerEdge\s+[TR]\d60\b/i, null, 2023],
  [/PowerEdge\s+[TR]\d70\b/i, null, 2025],
  // Fujitsu PRIMERGY : la génération Mx donne l'époque.
  [/PRIMERGY\s+\w+\s+M1\b/i, null, 2013],
  [/PRIMERGY\s+\w+\s+M2\b/i, null, 2015],
  [/PRIMERGY\s+\w+\s+M3\b/i, null, 2016],
  [/PRIMERGY\s+\w+\s+M4\b/i, null, 2018],
  [/PRIMERGY\s+\w+\s+M5\b/i, null, 2020],
  [/PRIMERGY\s+\w+\s+M6\b/i, null, 2022],
  [/PRIMERGY\s+\w+\s+M7\b/i, null, 2024],
  // Lenovo : certains remontent leur type machine (7Y48...) au lieu du nom.
  [/^\s*7Y4[89]|^\s*7Y5[01]/i, 'ThinkSystem ST50', 2018],
  [/^\s*7D8[JK]/i, 'ThinkSystem ST50 V2', 2021],
  [/^\s*7DF[34]/i, 'ThinkSystem ST50 V3', 2023],
  [/ThinkSystem\s+ST50\s+V3/i, null, 2023],
  [/ThinkSystem\s+ST50\s+V2/i, null, 2021],
  [/ThinkSystem\s+ST45\s+V3/i, null, 2024],
  [/ThinkSystem\s+ST50\b/i, null, 2018],
  [/ThinkSystem\s+ST250\s+V2/i, null, 2021],
  [/ThinkSystem\s+ST250\b/i, null, 2018],
  [/ThinkSystem\s+ST550\b/i, null, 2017],
  [/ThinkServer\s+(TS140|TS440|RS140)\b/i, null, 2014],
  [/ThinkServer\s+(TS150|TS460|RS160)\b/i, null, 2016],
  // HPE ProLiant ML / MicroServer.
  [/ProLiant\s+\w+\s+Gen8\b/i, null, 2012],
  [/ProLiant\s+\w+\s+Gen9\b/i, null, 2014],
  [/ProLiant\s+\w+\s+Gen10\s+Plus\b/i, null, 2020],
  [/ProLiant\s+\w+\s+Gen10\b/i, null, 2017],
  [/ProLiant\s+\w+\s+Gen11\b/i, null, 2023],
];

// Processeurs : [motif, année de sortie]. Un modèle se vend plusieurs années avec des processeurs plus
// récents (PowerEdge T160 de 2023 livré avec un Xeon 6315P de 2025) : on retient la plus récente des deux.
const CPU_CATALOG: [RegExp, number][] = [
  [/Xeon.*\b6\d{3}P\b/i, 2025],
  [/EPYC\s+4\d{3}P?\b/i, 2024],
  [/Xeon.*\bE-?\s?24\d\d/i, 2023],
  [/Xeon.*\bE-23\d\d/i, 2021],
  [/Xeon.*\bE-22\d\d/i, 2019],
  [/Xeon.*\bE-21\d\d/i, 2018],
  [/E3-12\d\d\s*v6/i, 2017],
  [/E3-12\d\d\s*v5/i, 2015],
  [/E3-12\d\d\s*v3/i, 2013],
  [/E3-12\d\d\s*v2/i, 2012],
  [/E3-?12\d\d\b/i, 2011],
  // Xeon Scalable : chiffre des centaines = génération (4214R : 2e génération, R = rafraîchissement 2020).
  [/(Bronze|Silver|Gold|Platinum)\s+\d5\d\d/i, 2024],
  [/(Bronze|Silver|Gold|Platinum)\s+\d4\d\d/i, 2023],
  [/(Bronze|Silver|Gold|Platinum)\s+\d3\d\d/i, 2021],
  [/(Bronze|Silver|Gold|Platinum)\s+\d2\d\dR/i, 2020],
  [/(Bronze|Silver|Gold|Platinum)\s+\d2\d\d/i, 2019],
  [/(Bronze|Silver|Gold|Platinum)\s+\d1\d\d/i, 2017],
  [/Core\(TM\)\s+i\d-9\d{3}/i, 2019],
  [/Core\(TM\)\s+i\d-8\d{3}/i, 2018],
  [/Core\(TM\)\s+i\d-7\d{3}/i, 2017],
  [/Core\(TM\)\s+i\d-6\d{3}/i, 2015],
  [/Core\(TM\)2/i, 2007],
];

const VIRTUAL_RE = /virtual|vmware|kvm|qemu|xen|hvm domu|bochs|parallels|virtualbox/i;

export interface HardwareInfo {
  vendor: string;
  model: string;
  virtual: boolean;
  /** Année estimée : sortie du modèle ou du processeur (la plus récente), sinon date du BIOS ; null pour une VM. */
  year: number | null;
  yearSource: 'modèle' | 'processeur' | 'BIOS' | null;
  ageYears: number | null;
  serial: string | null;
  biosVersion: string | null;
  biosDate: string | null;
  cpuName: string | null;
  cores: number | null;
  sockets: number | null;
  memGB: number | null;
}

function vendorOf(manufacturer: string, model: string, virtual: boolean): string {
  if (virtual) return /vmware/i.test(model + manufacturer) ? 'VMware' : /microsoft/i.test(manufacturer) || model === 'Virtual Machine' ? 'Hyper-V' : 'Virtuel';
  const m = `${manufacturer} ${model}`;
  if (/dell|poweredge/i.test(m)) return 'Dell';
  if (/fujitsu|primergy/i.test(m)) return 'Fujitsu';
  if (/lenovo|think(server|system)|^\s*7[A-Z0-9]{3}CTO/i.test(m)) return 'Lenovo';
  if (/\bhp\b|hpe|hewlett|proliant/i.test(m)) return 'HPE';
  if (/wortmann|terra/i.test(m)) return 'Terra (Wortmann)';
  if (/supermicro/i.test(m)) return 'Supermicro';
  const first = manufacturer.trim().split(/[\s,]+/)[0];
  return first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : 'Inconnu';
}

const nz = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function hardwareInfo(inv: Inventory | null | undefined): HardwareInfo | null {
  const h = inv?.hardware;
  if (!h) return null;
  const rawModel = (nz(h.model) ?? 'Inconnu').replace(/\s+/g, ' ');
  const manufacturer = nz(h.manufacturer) ?? '';
  const virtual = VIRTUAL_RE.test(rawModel) || /vmware|qemu|xen|innotek|parallels/i.test(manufacturer);

  let model = rawModel;
  let year: number | null = null;
  let yearSource: HardwareInfo['yearSource'] = null;
  if (!virtual) {
    const hit = CATALOG.find(([re]) => re.test(rawModel));
    const cpuYear = CPU_CATALOG.find(([re]) => re.test(h.cpuName ?? ''))?.[1] ?? null;
    if (hit) model = hit[1] ?? rawModel;
    if (hit && cpuYear && cpuYear > hit[2]) {
      year = cpuYear;
      yearSource = 'processeur';
    } else if (hit) {
      year = hit[2];
      yearSource = 'modèle';
    } else if (cpuYear) {
      year = cpuYear;
      yearSource = 'processeur';
    } else {
      const biosYear = h.biosDate ? new Date(h.biosDate).getUTCFullYear() : NaN;
      if (biosYear >= 1995 && biosYear <= new Date().getUTCFullYear()) {
        year = biosYear;
        yearSource = 'BIOS';
      }
    }
  }
  const vendor = vendorOf(manufacturer, rawModel, virtual);
  // « PowerEdge T150 » plutôt que « Dell PowerEdge T150 » : le fabricant est affiché à part.
  return {
    vendor,
    model,
    virtual,
    year,
    yearSource,
    ageYears: year === null ? null : new Date().getUTCFullYear() - year,
    serial: nz(h.serial),
    biosVersion: nz(h.biosVersion),
    biosDate: nz(h.biosDate),
    cpuName: nz(h.cpuName)?.replace(/\s+/g, ' ') ?? null,
    cores: typeof h.cores === 'number' ? h.cores : null,
    sockets: typeof h.sockets === 'number' ? h.sockets : null,
    memGB: typeof h.memGB === 'number' ? h.memGB : null,
  };
}
