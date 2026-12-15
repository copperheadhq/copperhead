/**
 * Structured part data (change add-structured-part-specs, design D4): what a
 * version 2 manifest says about each part, read through the category registry,
 * and what is wrong or missing in it. Pure, synchronous and network-free.
 *
 * Two kinds of finding, kept apart because they are overridden differently:
 *
 * - an error is data that is wrong (an unknown category, a voltage with no
 *   unit, an LCSC number that is not one, a value the specs contradict). It
 *   always blocks the supplier export: no flag can ship a wrong part.
 * - a gap is data that is missing (no manufacturer, no alternate, no rated
 *   voltage). It blocks the export unless `--allow-incomplete` turns it into
 *   a warning, because a missing field only means the order is less checked.
 *
 * A version 1 manifest has neither: none of this data exists in it, and an
 * old manifest must not gain a finding.
 */

import { isPlaceholderCell } from '../../memory/bom-table.js';
import { lcscNumber } from '../bom-export.js';
import {
  CATEGORIES,
  REGISTRY,
  categoryFitsPrefix,
  fieldOf,
  fieldsOf,
  inferCategory,
  isCategory,
  parseField,
  requiredFields,
  whenOf,
  type FieldSpec,
  type PartCategory,
  type SpecValue,
} from './categories.js';
import {
  ENTRY_KEY_ORDER,
  LIFECYCLES,
  MSL_LEVELS,
  PACKAGINGS,
  QUALIFICATIONS,
  SUPPLIER_IDS,
  refPrefix,
  type Alternate,
  type Lifecycle,
  type ManifestFinding,
  type PartsManifest,
  type SupplierPart,
} from './manifest.js';
import { resolveParts } from './resolve.js';
import { sameQuantity } from './units.js';

/** One part as the structured view (`export bom --json`, `parts check --json`) reports it. */
export interface PartRecord {
  ref: string;
  value: string;
  category: PartCategory | null;
  /** Where the category came from: the entry, the refdes prefix, or nowhere. */
  categorySource: 'stated' | 'inferred' | null;
  manufacturer: string | null;
  mpn: string | null;
  footprint: string | null;
  verified: boolean;
  offBoard: boolean;
  noPart: boolean;
  /** The LCSC catalog number, normalized (`C25804`), from a jlcpcb or lcsc supplier entry. */
  lcsc: string | null;
  suppliers: SupplierPart[];
  alternates: Alternate[];
  singleSource: string | null;
  /** Spec fields that parsed, by field name, with their base-unit values. */
  specs: Record<string, SpecValue>;
  tempRange: SpecValue | null;
  qualifications: string[];
  msl: string | null;
  rohs: boolean | null;
  /** Stated as not fitted on this build. */
  dnp: boolean;
  lifecycle: Lifecycle | null;
}

export interface PartDataReport {
  version: number;
  records: PartRecord[];
  /** Wrong data: blocks the export, always. */
  errors: ManifestFinding[];
  /** Missing data: blocks the export unless `--allow-incomplete`. */
  gaps: ManifestFinding[];
}

/** Common fields every orderable part needs in a version 2 manifest, in report order. */
export const COMMON_REQUIRED = ['category', 'mpn', 'manufacturer', 'footprint', 'suppliers', 'alternates'] as const;

/** The temperature range every category shares, read like any spec. */
export const TEMP_RANGE: FieldSpec = { name: 'tempRange', label: 'temperature range', type: { kind: 'range', unit: '°C' }, rule: 'contains', example: '-40°C..125°C' };

const LCSC_SUPPLIERS = new Set(['jlcpcb', 'lcsc']);
const LCSC_RE = /^C\d+$/;

/** Edit distance counting a swap of two neighbours as one edit ("volatge"), for "did you mean" on a mistyped key. */
export function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

function suggest(word: string, options: readonly string[]): string {
  const w = word.toLowerCase();
  const best = options
    .map((o) => ({ o, d: distance(w, o.toLowerCase()) }))
    .filter((x) => x.d <= Math.max(1, Math.floor(x.o.length / 4)))
    .sort((a, b) => a.d - b.d)[0];
  return best ? ` (did you mean "${best.o}"?)` : '';
}

const within = (list: readonly string[], v: string): boolean => list.includes(v);

/** Read an entry's (or an alternate's) specs: unknown keys and unreadable values go to `err`, the rest come back. */
function readSpecs(raw: Record<string, string>, category: PartCategory, where: string, err: (d: string) => void): Record<string, SpecValue> {
  const specs: Record<string, SpecValue> = {};
  const known = fieldsOf(category).map((x) => x.name);
  for (const [name, text] of Object.entries(raw)) {
    const field = fieldOf(category, name);
    if (!field) {
      err(`"${where}specs.${name}" is not a ${category} field${suggest(name, known)}; ${category} fields: ${known.join(', ') || 'none'}`);
      continue;
    }
    const parsed = parseField(field, text);
    if (!parsed.ok) err(`${where}specs.${name}: ${parsed.reason}`);
    else specs[name] = parsed.value;
  }
  return specs;
}

function readTempRange(text: string | undefined, where: string, err: (d: string) => void): SpecValue | null {
  if (text === undefined) return null;
  const r = parseField(TEMP_RANGE, text);
  if (r.ok) return r.value;
  err(`${where}tempRange: ${r.reason}`);
  return null;
}

function readQualifications(list: readonly string[] | undefined, where: string, err: (d: string) => void): string[] {
  const out: string[] = [];
  for (const q of list ?? []) {
    const canon = QUALIFICATIONS.find((x) => x.toUpperCase() === q.toUpperCase().replace(/\s+/g, '-'));
    if (canon) out.push(canon);
    else err(`${where}qualifications: "${q}" is not known${suggest(q, QUALIFICATIONS)}; use one of ${QUALIFICATIONS.join(', ')}`);
  }
  return out;
}

const mpnKey = (s: string): string => s.trim().toUpperCase();

/** The structured view and findings for a manifest. Empty findings for a version 1 manifest. */
export function checkPartData(manifest: PartsManifest): PartDataReport {
  const errors: ManifestFinding[] = [];
  const gaps: ManifestFinding[] = [];
  const v2 = manifest.version >= 2;
  const resolved = resolveParts(manifest);
  const records: PartRecord[] = [];

  for (const [i, e] of manifest.parts.entries()) {
    const r = resolved[i]!;
    const ref = e.ref;
    const err = (detail: string): void => void errors.push({ ref, detail: `${ref}: ${detail}` });
    const gap = (detail: string): void => void gaps.push({ ref, detail: `${ref}: ${detail}` });
    const prefix = refPrefix(ref);

    // category: stated, or inferred from an unambiguous prefix
    let category: PartCategory | null = null;
    let categorySource: PartRecord['categorySource'] = null;
    if (e.category !== undefined) {
      if (!isCategory(e.category)) err(`unknown category "${e.category}"${suggest(e.category, CATEGORIES)}; use one of ${CATEGORIES.join(', ')}`);
      else if (!categoryFitsPrefix(e.category, prefix)) {
        err(`category "${e.category}" does not fit refdes prefix ${prefix} (a ${prefix} part is ${describePrefix(prefix)}); fix the category, or use "other" for a part the prefix does not describe`);
      } else {
        category = e.category;
        categorySource = 'stated';
      }
    } else if (v2) {
      const inferred = inferCategory(prefix);
      if (inferred) {
        category = inferred;
        categorySource = 'inferred';
      }
    }

    // suppliers: known ids, real LCSC numbers, one number per supplier
    const suppliers = e.suppliers ?? [];
    let lcsc: string | null = null;
    const bySupplier = new Map<string, string>();
    for (const s of suppliers) {
      if (!(SUPPLIER_IDS as readonly string[]).includes(s.supplier)) {
        err(`unknown supplier "${s.supplier}"${suggest(s.supplier, SUPPLIER_IDS)}; use one of ${SUPPLIER_IDS.join(', ')}`);
        continue;
      }
      if (s.packaging !== undefined && !within(PACKAGINGS, s.packaging)) err(`unknown packaging "${s.packaging}"${suggest(s.packaging, PACKAGINGS)}; use one of ${PACKAGINGS.join(', ')}`);
      let number = s.partNumber;
      if (LCSC_SUPPLIERS.has(s.supplier)) {
        number = lcscNumber(s.partNumber);
        if (!LCSC_RE.test(number)) {
          err(`${s.supplier} part number "${s.partNumber}" is not an LCSC number (C followed by digits, like C25804)`);
          continue;
        }
        if (lcsc && lcsc !== number) err(`two different LCSC numbers, ${lcsc} and ${number}; a part has one LCSC catalog number`);
        lcsc ??= number;
        continue;
      }
      // "other" may legitimately list several shops; a named distributor has one number per part
      if (s.supplier !== 'other') {
        const prev = bySupplier.get(s.supplier);
        if (prev && prev !== number) err(`two different ${s.supplier} part numbers, ${prev} and ${number}`);
        bySupplier.set(s.supplier, number);
      }
    }

    // alternates: not the part itself, and not alongside a single-source claim
    const alternates = e.alternates ?? [];
    if (e.mpn) {
      for (const a of alternates) {
        if (mpnKey(a.mpn) === mpnKey(e.mpn)) err(`alternate ${a.manufacturer} ${a.mpn} is the part itself; an alternate is another maker's part`);
      }
    }
    if (e.singleSource && alternates.length) err(`"singleSource" says there is no alternate, but ${alternates.length} ${alternates.length === 1 ? 'is' : 'are'} listed; keep one or the other`);

    // specs: every key known to the category, every value readable
    let specs: Record<string, SpecValue> = {};
    const stated = e.specs ?? {};
    const spec = category ? REGISTRY[category] : null;
    if (Object.keys(stated).length && !category && e.category === undefined) {
      err(`"specs" need a category to be read; give "category" (${prefix ? `prefix ${prefix} does not imply one` : 'no refdes prefix'})`);
    } else if (category) {
      specs = readSpecs(stated, category, '', err);
      // the value drawn on the sheet and the spec must name the same part
      const primary = spec!.primary;
      const own = primary ? specs[primary] : undefined;
      if (primary && own?.value !== undefined) {
        const fromValue = parseField(fieldOf(category, primary)!, e.value);
        if (fromValue.ok && fromValue.value.value !== undefined && !sameQuantity(fromValue.value.value, own.value)) {
          err(`value "${e.value}" and specs.${primary} "${own.raw}" disagree; the sheet and the order would name different parts`);
        }
      }
    }
    const kind = spec?.discriminator ? specs[spec.discriminator]?.text : undefined;
    const when = category ? whenOf(category, kind) : undefined;
    for (const [name, shape] of Object.entries(when?.shape ?? {})) {
      const v = specs[name];
      if (v && !shape.match.test(v.text)) err(`specs.${name}: "${v.raw}" is not a ${name} of ${spec!.discriminator} ${kind}; write it like ${shape.example}`);
    }
    for (const [name, allowed] of Object.entries(when?.restrict ?? {})) {
      const v = specs[name];
      if (v && !allowed.includes(v.text)) err(`specs.${name}: ${v.text} is not a ${name} of ${spec!.discriminator} ${kind}; use one of ${allowed.join(', ')}`);
    }

    // common fields (design D10)
    const tempRange = readTempRange(e.tempRange, '', err);
    const qualifications = readQualifications(e.qualifications, '', err);
    if (e.msl !== undefined && !within(MSL_LEVELS, e.msl.toLowerCase())) err(`msl "${e.msl}" is not a moisture sensitivity level; use one of ${MSL_LEVELS.join(', ')}`);
    if (e.lifecycle) {
      const { status, asOf } = e.lifecycle;
      if (!within(LIFECYCLES, status)) err(`lifecycle status "${status}" is not known${suggest(status, LIFECYCLES)}; use one of ${LIFECYCLES.join(', ')}`);
      if (asOf !== undefined && !isDay(asOf)) err(`lifecycle.asOf "${asOf}" is not a date; write it like 2026-12-01`);
    }

    // an alternate's own data is read by the same rules; comparing it with the part is a separate step
    if (category) {
      for (const a of alternates) {
        const altErr = (d: string): void => err(`alternate ${a.manufacturer} ${a.mpn}: ${d}`);
        readSpecs(a.specs ?? {}, category, '', altErr);
        readTempRange(a.tempRange, '', altErr);
        readQualifications(a.qualifications, '', altErr);
      }
    }

    if (e.unknownKeys?.length) {
      for (const k of e.unknownKeys) err(`unknown field "${k}"${suggest(k, ENTRY_KEY_ORDER)}; it is ignored, so whatever it was meant to say is lost`);
    }
    if (e.noPart && (suppliers.length || alternates.length || e.manufacturer)) {
      err(`"noPart" is true but the entry names ${suppliers.length ? 'suppliers' : alternates.length ? 'alternates' : 'a manufacturer'}; a board feature has nothing to buy`);
    }

    // completeness: what an orderable part must say (a board feature is exempt)
    if (v2 && !e.noPart) {
      if (!category && e.category === undefined) gap(`no "category" and prefix ${prefix || '(none)'} does not imply one; give one of ${CATEGORIES.join(', ')}`);
      if (!e.mpn || isPlaceholderCell(e.mpn)) gap('no "mpn"; give the manufacturer part number');
      if (!e.manufacturer) gap('no "manufacturer"; name who makes the part (it goes on the distributor carts)');
      if (!r.offBoard && !r.footprint) gap('no "footprint"; give the installed footprint id, or "package" for a passive');
      if (!suppliers.length) gap('no "suppliers"; give at least one, like {"supplier": "lcsc", "partNumber": "C25804"}');
      if (!alternates.length && !e.singleSource) gap('no "alternates"; give a second source {"manufacturer", "mpn"}, or "singleSource" with the reason there is none');
      if (category) {
        const who = kind === undefined ? `a ${category}` : `a ${category} of ${spec!.discriminator} ${kind}`;
        const base = new Set(spec!.required.map((x) => x.name));
        for (const field of requiredFields(category, kind)) {
          if (!(field.name in stated)) gap(`no specs.${field.name} (${field.label}); ${base.has(field.name) ? `a ${category}` : who} needs it, like "${field.example}"`);
        }
        for (const set of spec!.oneOf ?? []) {
          if (!set.some((n) => n in stated)) gap(`no ${set.map((n) => `specs.${n}`).join(' or ')}; a ${category} needs at least one, like "${fieldOf(category, set[0]!)!.example}"`);
        }
      }
    }

    records.push({
      ref,
      value: e.value,
      category,
      categorySource,
      manufacturer: e.manufacturer ?? null,
      mpn: r.mpn,
      footprint: r.offBoard ? null : r.footprint,
      verified: r.verified,
      offBoard: r.offBoard,
      noPart: r.noPart,
      lcsc,
      suppliers,
      alternates,
      singleSource: e.singleSource ?? null,
      specs,
      tempRange,
      qualifications,
      msl: e.msl ?? null,
      rohs: e.rohs ?? null,
      dnp: e.dnp === true,
      lifecycle: e.lifecycle ?? null,
    });
  }
  return { version: manifest.version, records, errors, gaps };
}

function isDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function describePrefix(prefix: string): string {
  const c = inferCategory(prefix);
  return c ? `a ${c}` : 'not that';
}
