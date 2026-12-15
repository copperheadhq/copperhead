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
}

/** Where the part is bought, and that supplier's own part number (an LCSC `C` number for jlcpcb/lcsc). */
export interface SupplierPart {
  supplier: string;
  partNumber: string;
}

/** Supplier ids a version 2 entry may name. `jlcpcb` and `lcsc` both carry the LCSC catalog number. */
export const SUPPLIER_IDS = ['jlcpcb', 'lcsc', 'digikey', 'mouser', 'other'] as const;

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
  /** Keys the entry carries that version 2 does not define (typos such as "manufactuer"); set by the parser. */
  unknownKeys?: string[];
}

/** Every key a version 2 entry may carry. `verification` is reserved for the web part check and read by nothing yet. */
const V1_KEYS = ['ref', 'value', 'group', 'libId', 'footprint', 'package', 'mpn', 'rationale', 'verified', 'offBoard', 'noPart'];
const V2_KEYS = new Set([...V1_KEYS, 'category', 'manufacturer', 'specs', 'alternates', 'suppliers', 'singleSource', 'verification']);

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
  if (findings.length) return { manifest: null, findings };
  return { manifest: { version, parts, ...(substitutions ? { substitutions } : {}) }, findings };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => isStr(v) && v.trim() !== '';

/**
 * The version 2 fields of one entry, typed, or the first shape finding. Only
 * JSON types are checked here; whether a category, supplier or spec value is
 * one the registry knows is a separate, per-field finding (data.ts), so one
 * mistyped voltage never makes the whole manifest unreadable.
 */
function parseV2Fields(ref: string, e: Record<string, unknown>): { fields: Partial<PartEntry>; finding?: string } {
  const fields: Partial<PartEntry> = {};
  for (const k of ['category', 'manufacturer', 'singleSource'] as const) {
    const v = e[k];
    if (!optStr(v)) return { fields, finding: `${ref}: "${k}" must be a string, got ${JSON.stringify(v)}` };
    if (isStr(v) && v.trim()) fields[k] = k === 'category' ? v.trim().toLowerCase() : v.trim();
  }
  if (e.specs !== undefined) {
    if (!isObj(e.specs)) return { fields, finding: `${ref}: "specs" must be an object of field → value, like {"voltage": "25V"}` };
    const specs: Record<string, string> = {};
    for (const [k, v] of Object.entries(e.specs)) {
      if (!isStr(v)) return { fields, finding: `${ref}: "specs.${k}" must be a string with its unit (like "25V"), got ${JSON.stringify(v)}` };
      if (v.trim()) specs[k] = v.trim();
    }
    fields.specs = specs;
  }
  if (e.alternates !== undefined) {
    if (!Array.isArray(e.alternates)) return { fields, finding: `${ref}: "alternates" must be an array of {"manufacturer", "mpn"}` };
    const alternates: Alternate[] = [];
    for (const [i, a] of e.alternates.entries()) {
      if (!isObj(a) || !nonEmpty(a.manufacturer) || !nonEmpty(a.mpn)) {
        return { fields, finding: `${ref}: alternates[${i}] needs a non-empty "manufacturer" and "mpn"` };
      }
      alternates.push({ manufacturer: a.manufacturer.trim(), mpn: a.mpn.trim() });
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
      suppliers.push({ supplier: x.supplier.trim().toLowerCase(), partNumber: x.partNumber.trim() });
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
