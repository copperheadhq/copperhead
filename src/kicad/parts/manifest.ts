/**
 * The parts manifest (`docs/parts.intent.json`): the structured artifact the
 * part-selection stage authors instead of BOM.md (change
 * structured-part-selection, design D1). One entry per refdes. BOM.md is
 * rendered from it (`render.ts`), the stage gate is its validator
 * (`validate.ts`), and stage 4 reads its verified lib_ids and footprints.
 *
 * Shape parsing lives here, pure and synchronous: a manifest that is not even
 * the right shape comes back as findings the model can act on, never as a
 * TypeError from deeper code.
 */

import { canonicalSha256 } from './canonical.js';

/** The newest manifest version this reader writes and validates. */
export const MANIFEST_VERSION = 2;
/**
 * Versions this reader accepts. Version 1 is the part-selection manifest the
 * create pipeline writes; version 2 (change add-structured-part-specs) adds
 * structured part data. A version 1 file parses exactly as it always did:
 * the version 2 fields are read only from a version 2 file, so an old
 * manifest can neither gain a finding nor change what it renders.
 */
export const SUPPORTED_MANIFEST_VERSIONS: readonly number[] = [1, 2];
export const MANIFEST_FILENAME = 'parts.intent.json';

/** A second source for the same function: another maker's part number. */
export interface Alternate {
  manufacturer: string;
  mpn: string;
  /** What the alternate is rated at, read and compared with the part by the category's rules. */
  specs?: Record<string, string>;
  tempRange?: string;
  qualifications?: string[];
}

/** Where the part is bought, and that supplier's own part number (an LCSC `C` number for jlcpcb/lcsc). */
export interface SupplierPart {
  supplier: string;
  partNumber: string;
  /** One of PACKAGINGS; never inferred from the MPN. */
  packaging?: string;
}

/** Supplier ids a version 2 entry may name. `jlcpcb` and `lcsc` both carry the LCSC catalog number. */
export const SUPPLIER_IDS = ['jlcpcb', 'lcsc', 'digikey', 'mouser', 'other'] as const;
export const PACKAGINGS = ['cut_tape', 'reel', 'tray', 'tube', 'bulk'] as const;
export const LIFECYCLES = ['active', 'nrnd', 'ltb', 'obsolete'] as const;
export const MSL_LEVELS = ['1', '2', '2a', '3', '4', '5', '5a', '6'] as const;
export const QUALIFICATIONS = [
  'AEC-Q100-G0', 'AEC-Q100-G1', 'AEC-Q100-G2', 'AEC-Q100-G3', 'AEC-Q101',
  'AEC-Q200-G0', 'AEC-Q200-G1', 'AEC-Q200-G2', 'AEC-Q200-G3', 'AEC-Q200-G4',
  'UL', 'ENEC', 'VDE', 'CQC',
] as const;

/** Where the part stood when it was chosen: a note of the choice, checked against no supplier here. */
export interface Lifecycle {
  status: string;
  /** The day it was read, `YYYY-MM-DD`. */
  asOf?: string;
  source?: string;
}

/** What the board needs of every part on it. */
export interface Requirements {
  tempRange?: string;
  qualifications?: string[];
  rohs?: boolean;
}

export interface PartEntry {
  ref: string;
  /** The component value as drawn on the sheet (`4.7uF`, `STM32F103C8T6`); never prose. */
  value: string;
  /** SUBSYSTEMS.md heading this part belongs to. */
  group?: string;
  /** Exact installed lib_id. Required for an active part; derived for a passive given `package`. */
  libId?: string;
  /** Exact installed footprint id (`Lib:Name`). Required unless off-board; derived for a passive given `package`. */
  footprint?: string;
  /** Passive package shorthand (`0603`, `SOD-123`, `3mm`): expanded by the passive table. */
  package?: string;
  mpn?: string;
  rationale?: string;
  /** False (the default) renders the MPN with the UNVERIFIED flag. */
  verified?: boolean;
  /** A BOM line with no place on the board (a battery with leads, a cable): exempt from symbol/footprint/pad checks. */
  offBoard?: boolean;
  /** A board feature with nothing to buy (a mounting hole, a fiducial, a pad test point): on the board, exempt from the MPN rule. */
  noPart?: boolean;

  // ---- version 2 (add-structured-part-specs): read only from a version 2 manifest ----
  /** One of CATEGORIES (categories.ts); inferred from the refdes prefix when absent and unambiguous. */
  category?: string;
  manufacturer?: string;
  /** Spec field → value with its unit (`"voltage": "25V"`), per the category's registry entry. */
  specs?: Record<string, string>;
  /** Second sources for the same function. */
  alternates?: Alternate[];
  suppliers?: SupplierPart[];
  /** Why the part has no alternate (a single-source IC): stands in for `alternates` in the completeness rule. */
  singleSource?: string;
  /** Operating temperature range (`-40°C..125°C`). */
  tempRange?: string;
  qualifications?: string[];
  /** Moisture sensitivity level. */
  msl?: string;
  rohs?: boolean;
  /** Not fitted on this build: the entry keeps its data and orders nothing. */
  dnp?: boolean;
  lifecycle?: Lifecycle;
  /** Keys the entry carries that version 2 does not define (typos such as "manufactuer"); set by the parser. */
  unknownKeys?: string[];
}

/** Every key a version 2 entry may carry. `verification` is reserved for the web part check and read by nothing yet. */
export const V1_KEYS = ['ref', 'value', 'group', 'libId', 'footprint', 'package', 'mpn', 'rationale', 'verified', 'offBoard', 'noPart'];
const V2_KEYS = new Set([...V1_KEYS, 'category', 'manufacturer', 'specs', 'alternates', 'suppliers', 'singleSource', 'tempRange', 'qualifications', 'msl', 'rohs', 'dnp', 'lifecycle', 'verification']);

/** Every top-level key of a version 2 manifest, in the order writers put them. */
export const MANIFEST_KEY_ORDER: readonly string[] = ['$schema', 'version', 'requirements', 'parts', 'substitutions'];

/**
 * The one order every writer puts an entry's keys in (design D19): what the
 * part is first, then where it goes, what it is rated at, and the rest.
 */
export const ENTRY_KEY_ORDER = [
  'ref', 'category', 'manufacturer', 'mpn', 'value', 'group', 'libId', 'footprint', 'package', 'suppliers', 'alternates', 'singleSource',
  'specs', 'tempRange', 'qualifications', 'msl', 'rohs', 'lifecycle', 'rationale', 'verified', 'dnp', 'offBoard', 'noPart', 'verification',
] as const;

export interface Substitution {
  ref: string;
  /** The part the design asked for. */
  wanted: string;
  /** The part the entry now carries (its value, MPN or lib_id). */
  chosen: string;
  reason: string;
}

export interface PartsManifest {
  version: number;
  parts: PartEntry[];
  substitutions?: Substitution[];
  /** Version 2: what the board needs of every orderable part. */
  requirements?: Requirements;
  /** Version 2: SHA-256 of the file's canonical JSON, which names it in every output made from it. */
  sha256?: string;
}

export interface ManifestFinding {
  /** The refdes the finding concerns, when it concerns one. */
  ref?: string;
  detail: string;
}

/** `U1`, `R12`, `R12A`, `BT1`, `J3`: letters, digits, an optional letter suffix. */
const REFDES = /^[A-Za-z]+\d+[A-Za-z]?$/;
/** `C5-C8`, `SW3..SW16`, `R1, R2`, `R1/R2`: several parts in one cell. */
const GROUPED = /[-–,/]|\.\./;

const isStr = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';
const optBool = (v: unknown): v is boolean | undefined => v === undefined || typeof v === 'boolean';

/**
 * Parse manifest JSON into a typed manifest, or into shape findings. A
 * manifest with any shape finding is returned as null: a half-typed manifest
 * would only move the TypeError downstream.
 */
export function parseManifest(json: string): { manifest: PartsManifest | null; findings: ManifestFinding[] } {
  const findings: ManifestFinding[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    return { manifest: null, findings: [{ detail: `parts manifest is not valid JSON (${(e as Error).message})` }] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { manifest: null, findings: [{ detail: 'parts manifest must be a JSON object with "version" and "parts"' }] };
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.version !== 'number' || !SUPPORTED_MANIFEST_VERSIONS.includes(o.version)) {
    findings.push({ detail: `unsupported manifest version ${JSON.stringify(o.version)}; this validator supports version ${SUPPORTED_MANIFEST_VERSIONS.join(' or ')}` });
  }
  const version = o.version === 2 ? 2 : 1;
  if (!Array.isArray(o.parts)) {
    findings.push({ detail: '"parts" must be an array of part entries' });
    return { manifest: null, findings };
  }
  const parts: PartEntry[] = [];
  const seen = new Set<string>();
  o.parts.forEach((p, i) => {
    const label = (p as { ref?: unknown })?.ref;
    const where = isStr(label) && label ? label : `parts[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      findings.push({ detail: `${where}: a part entry must be an object` });
      return;
    }
    const e = p as Record<string, unknown>;
    if (!isStr(e.ref) || !e.ref.trim()) {
      findings.push({ detail: `${where}: "ref" must be a non-empty string` });
      return;
    }
    const ref = e.ref.trim();
    if (GROUPED.test(ref) || /\s/.test(ref)) {
      findings.push({ ref, detail: `${ref}: one entry per refdes — a grouped refdes ("C5-C8", "R1, R2") cannot be matched by the schematic stage; split it into one entry each` });
      return;
    }
    if (!REFDES.test(ref)) {
      findings.push({ ref, detail: `${ref}: not a refdes (letters then digits, e.g. U1, R12, BT1)` });
      return;
    }
    if (seen.has(ref)) {
      findings.push({ ref, detail: `duplicate refdes ${ref}` });
      return;
    }
    if (!isStr(e.value)) {
      findings.push({ ref, detail: `${ref}: "value" must be a string` });
      return;
    }
    for (const k of ['group', 'libId', 'footprint', 'package', 'mpn', 'rationale'] as const) {
      if (!optStr(e[k])) {
        findings.push({ ref, detail: `${ref}: "${k}" must be a string, got ${JSON.stringify(e[k])}` });
        return;
      }
    }
    for (const k of ['verified', 'offBoard', 'noPart'] as const) {
      if (!optBool(e[k])) {
        findings.push({ ref, detail: `${ref}: "${k}" must be true or false, got ${JSON.stringify(e[k])}` });
        return;
      }
    }
    const v2 = version === 2 ? parseV2Fields(ref, e) : { fields: {} };
    if (v2.finding) {
      findings.push({ ref, detail: v2.finding });
      return;
    }
    seen.add(ref);
    const entry: PartEntry = { ref, value: e.value.trim(), ...v2.fields };
    for (const k of ['group', 'libId', 'footprint', 'package', 'mpn', 'rationale'] as const) {
      const v = e[k];
      if (isStr(v) && v.trim()) entry[k] = v.trim();
    }
    if (e.verified !== undefined) entry.verified = e.verified as boolean;
    if (e.offBoard !== undefined) entry.offBoard = e.offBoard as boolean;
    if (e.noPart !== undefined) entry.noPart = e.noPart as boolean;
    parts.push(entry);
  });
  let substitutions: Substitution[] | undefined;
  if (o.substitutions !== undefined) {
    if (!Array.isArray(o.substitutions)) {
      findings.push({ detail: '"substitutions" must be an array of {ref, wanted, chosen, reason}' });
    } else {
      substitutions = [];
      o.substitutions.forEach((s, i) => {
        const e = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
        const ref = isStr(e.ref) ? e.ref.trim() : '';
        const where = ref || `substitutions[${i}]`;
        for (const k of ['ref', 'wanted', 'chosen', 'reason'] as const) {
          if (!isStr(e[k]) || !e[k].trim()) {
            findings.push({ ...(ref ? { ref } : {}), detail: `${where}: substitution needs a non-empty "${k}"${k === 'reason' ? ' (why the wanted part could not be used)' : ''}` });
            return;
          }
        }
        substitutions!.push({ ref, wanted: (e.wanted as string).trim(), chosen: (e.chosen as string).trim(), reason: (e.reason as string).trim() });
      });
    }
  }
  let requirements: Requirements | undefined;
  if (version === 2 && o.requirements !== undefined) {
    const r = parseRequirements(o.requirements);
    if ('finding' in r) findings.push({ detail: r.finding });
    else requirements = r.requirements;
  }
  if (version === 2) {
    // a misspelled "requirements" would switch its gate off without a word
    for (const k of Object.keys(o)) {
      if (!MANIFEST_KEY_ORDER.includes(k)) findings.push({ detail: `"${k}" is not a manifest field; a version 2 manifest takes ${MANIFEST_KEY_ORDER.join(', ')}` });
    }
  }
  if (version === 2 && !optStr(o.$schema)) findings.push({ detail: '"$schema" must be a string' });
  if (findings.length) return { manifest: null, findings };
  return {
    manifest: {
      version,
      parts,
      ...(substitutions ? { substitutions } : {}),
      ...(requirements ? { requirements } : {}),
      ...(version === 2 ? { sha256: canonicalSha256(raw) } : {}),
    },
    findings,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => isStr(v) && v.trim() !== '';

/** A list of strings, trimmed, or null when it is not one. */
const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every(nonEmpty) ? v.map((x) => x.trim()) : null);

/** `specs` as an object of strings, or the finding. `where` prefixes the message ("C5: alternates[0]."). */
function parseSpecs(v: unknown, where: string): { specs: Record<string, string> } | { finding: string } {
  if (!isObj(v)) return { finding: `${where}"specs" must be an object of field → value, like {"voltage": "25V"}` };
  const specs: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!isStr(x)) return { finding: `${where}"specs.${k}" must be a string with its unit (like "25V"), got ${JSON.stringify(x)}` };
    if (x.trim()) specs[k] = x.trim();
  }
  return { specs };
}

function parseRequirements(v: unknown): { requirements: Requirements } | { finding: string } {
  if (!isObj(v)) return { finding: '"requirements" must be an object, like {"tempRange": "-40°C..85°C"}' };
  const unknown = Object.keys(v).find((k) => !['tempRange', 'qualifications', 'rohs'].includes(k));
  if (unknown) return { finding: `"requirements" has an unknown field "${unknown}"; it takes tempRange, qualifications and rohs` };
  const out: Requirements = {};
  if (v.tempRange !== undefined) {
    if (!nonEmpty(v.tempRange)) return { finding: '"requirements.tempRange" must be a range like "-40°C..85°C"' };
    out.tempRange = v.tempRange.trim();
  }
  if (v.qualifications !== undefined) {
    const list = strings(v.qualifications);
    if (!list) return { finding: '"requirements.qualifications" must be an array of strings' };
    out.qualifications = list;
  }
  if (v.rohs !== undefined) {
    if (typeof v.rohs !== 'boolean') return { finding: '"requirements.rohs" must be true or false' };
    out.rohs = v.rohs;
  }
  return { requirements: out };
}

/**
 * The version 2 fields of one entry, typed, or the first shape finding. Only
 * JSON types are checked here; whether a category, supplier or spec value is
 * one the registry knows is a separate, per-field finding (data.ts), so one
 * mistyped voltage never makes the whole manifest unreadable.
 */
function parseV2Fields(ref: string, e: Record<string, unknown>): { fields: Partial<PartEntry>; finding?: string } {
  const fields: Partial<PartEntry> = {};
  for (const k of ['category', 'manufacturer', 'singleSource', 'tempRange', 'msl'] as const) {
    const v = e[k];
    if (!optStr(v)) return { fields, finding: `${ref}: "${k}" must be a string, got ${JSON.stringify(v)}` };
    if (isStr(v) && v.trim()) fields[k] = k === 'category' ? v.trim().toLowerCase() : v.trim();
  }
  if (e.specs !== undefined) {
    const r = parseSpecs(e.specs, `${ref}: `);
    if ('finding' in r) return { fields, finding: r.finding };
    fields.specs = r.specs;
  }
  if (e.qualifications !== undefined) {
    const list = strings(e.qualifications);
    if (!list) return { fields, finding: `${ref}: "qualifications" must be an array of strings, like ["AEC-Q200-G1"]` };
    fields.qualifications = list;
  }
  for (const k of ['rohs', 'dnp'] as const) {
    const v = e[k];
    if (!optBool(v)) return { fields, finding: `${ref}: "${k}" must be true or false, got ${JSON.stringify(v)}` };
    if (v !== undefined) fields[k] = v;
  }
  if (e.lifecycle !== undefined) {
    const l = e.lifecycle;
    if (!isObj(l) || !nonEmpty(l.status) || !optStr(l.asOf) || !optStr(l.source)) {
      return { fields, finding: `${ref}: "lifecycle" must be {"status", "asOf", "source"} with a non-empty "status" (${LIFECYCLES.join(', ')})` };
    }
    const extra = Object.keys(l).find((k) => !['status', 'asOf', 'source'].includes(k));
    if (extra) return { fields, finding: `${ref}: lifecycle."${extra}" is not a known field; it takes status, asOf and source` };
    fields.lifecycle = { status: l.status.trim().toLowerCase(), ...(nonEmpty(l.asOf) ? { asOf: l.asOf.trim() } : {}), ...(nonEmpty(l.source) ? { source: l.source.trim() } : {}) };
  }
  if (e.alternates !== undefined) {
    if (!Array.isArray(e.alternates)) return { fields, finding: `${ref}: "alternates" must be an array of {"manufacturer", "mpn"}` };
    const alternates: Alternate[] = [];
    for (const [i, a] of e.alternates.entries()) {
      if (!isObj(a) || !nonEmpty(a.manufacturer) || !nonEmpty(a.mpn)) {
        return { fields, finding: `${ref}: alternates[${i}] needs a non-empty "manufacturer" and "mpn"` };
      }
      const alt: Alternate = { manufacturer: a.manufacturer.trim(), mpn: a.mpn.trim() };
      const where = `${ref}: alternates[${i}].`;
      if (a.specs !== undefined) {
        const r = parseSpecs(a.specs, where);
        if ('finding' in r) return { fields, finding: r.finding };
        alt.specs = r.specs;
      }
      if (!optStr(a.tempRange)) return { fields, finding: `${where}"tempRange" must be a string like "-40°C..85°C"` };
      if (nonEmpty(a.tempRange)) alt.tempRange = a.tempRange.trim();
      if (a.qualifications !== undefined) {
        const list = strings(a.qualifications);
        if (!list) return { fields, finding: `${where}"qualifications" must be an array of strings` };
        alt.qualifications = list;
      }
      const extra = Object.keys(a).find((k) => !['manufacturer', 'mpn', 'specs', 'tempRange', 'qualifications'].includes(k));
      if (extra) return { fields, finding: `${where}"${extra}" is not a known field; an alternate takes manufacturer, mpn, specs, tempRange and qualifications` };
      alternates.push(alt);
    }
    fields.alternates = alternates;
  }
  if (e.suppliers !== undefined) {
    if (!Array.isArray(e.suppliers)) return { fields, finding: `${ref}: "suppliers" must be an array of {"supplier", "partNumber"}` };
    const suppliers: SupplierPart[] = [];
    for (const [i, x] of e.suppliers.entries()) {
      if (!isObj(x) || !nonEmpty(x.supplier) || !nonEmpty(x.partNumber)) {
        return { fields, finding: `${ref}: suppliers[${i}] needs a non-empty "supplier" (${SUPPLIER_IDS.join(', ')}) and "partNumber"` };
      }
      if (!optStr(x.packaging)) return { fields, finding: `${ref}: suppliers[${i}].packaging must be one of ${PACKAGINGS.join(', ')}` };
      const extra = Object.keys(x).find((k) => !['supplier', 'partNumber', 'packaging'].includes(k));
      if (extra) return { fields, finding: `${ref}: suppliers[${i}]."${extra}" is not a known field; a supplier takes supplier, partNumber and packaging` };
      suppliers.push({ supplier: x.supplier.trim().toLowerCase(), partNumber: x.partNumber.trim(), ...(nonEmpty(x.packaging) ? { packaging: x.packaging.trim().toLowerCase() } : {}) });
    }
    fields.suppliers = suppliers;
  }
  const unknown = Object.keys(e).filter((k) => !V2_KEYS.has(k));
  if (unknown.length) fields.unknownKeys = unknown;
  return { fields };
}

/** Refdes prefix (`R12A` → `R`, `LED3` → `LED`). */
export function refPrefix(ref: string): string {
  return /^[A-Za-z]+/.exec(ref)?.[0]?.toUpperCase() ?? '';
}

/** Natural refdes order: R2 before R10, C before R. */
export function compareRefs(a: string, b: string): number {
  const x = /^([A-Za-z]*)(\d*)(.*)$/.exec(a)!;
  const y = /^([A-Za-z]*)(\d*)(.*)$/.exec(b)!;
  const cmp = (p: string, q: string): number => (p < q ? -1 : p > q ? 1 : 0);
  return cmp(x[1]!.toUpperCase(), y[1]!.toUpperCase()) || Number(x[2] || 0) - Number(y[2] || 0) || cmp(x[3]!, y[3]!) || cmp(a, b);
}

/** An object with its known keys in `order`, then any other key as it was. */
function ordered(o: Record<string, unknown>, order: readonly string[]): Record<string, unknown> {
  const known = order.filter((k) => Object.hasOwn(o, k));
  return Object.fromEntries([...known, ...Object.keys(o).filter((k) => !order.includes(k))].map((k) => [k, o[k]]));
}

/**
 * A version 2 manifest's JSON text as every writer writes it (design D19):
 * entry keys in one order, specs in the registry's order (`specOrder`),
 * entries in natural refdes order. Only the order changes; every value,
 * including a key no version defines, is kept. Text that is not a version 2
 * manifest is returned as it was.
 */
export function formatManifestJson(json: string, specOrder: (entry: Record<string, unknown>) => readonly string[]): string {
  let o: unknown;
  try {
    o = JSON.parse(json);
  } catch {
    return json;
  }
  if (!isObj(o) || o.version !== 2 || !Array.isArray(o.parts) || !o.parts.every((p) => isObj(p) && isStr(p.ref))) return json;
  const parts = (o.parts as Record<string, unknown>[])
    .map((p) => {
      const e = ordered(p, ENTRY_KEY_ORDER);
      if (isObj(e.specs)) e.specs = ordered(e.specs, specOrder(p));
      return e;
    })
    .sort((a, b) => compareRefs((a.ref as string).trim(), (b.ref as string).trim()));
  return `${JSON.stringify(ordered({ ...o, parts }, MANIFEST_KEY_ORDER), null, 2)}\n`;
}
