/**
 * Structured part data (change add-structured-part-specs, design D4): what a
 * version 2 manifest says about each part, read through the category registry,
 * and what is wrong or missing in it. Pure, synchronous and network-free.
 *
 * Three kinds of finding, kept apart because they are overridden differently:
 *
 * - an error is data that is wrong (an unknown category, a voltage with no
 *   unit, an LCSC number that is not one, a value the specs contradict). It
 *   always blocks the supplier export: no flag can ship a wrong part.
 * - a gap is data that is missing (no manufacturer, no alternate, no rated
 *   voltage). It blocks the export unless `--allow-incomplete` turns it into
 *   a warning, because a missing field only means the order is less checked.
 * - a warning is data that is suspicious but can be right (two MPNs that differ
 *   only in O and 0, a part its maker is winding down). It blocks nothing.
 *
 * A version 1 manifest has none of them: none of this data exists in it, and an
 * old manifest must not gain a finding.
 */

import { isPlaceholderCell } from '../../memory/bom-table.js';
import { lcscNumber, orderableMpn } from '../bom-export.js';
import {
  CATEGORIES,
  REGISTRY,
  categoryFitsPrefix,
  fieldOf,
  fieldsOf,
  inferCategory,
  isCategory,
  parseField,
  isNegative,
  meetsQualification,
  oneOfSets,
  qualificationApplies,
  qualifies,
  requiredFields,
  sameConditions,
  sameSpec,
  whenOf,
  type FieldSpec,
  type PartCategory,
  type SpecValue,
  ratingsInValue,
} from './categories.js';
import { compareSpec, type Comparison } from './compare.js';
import { lookalikeKey, manufacturerKey, mpnKey, sameManufacturer } from './manufacturers.js';
import {
  ENTRY_KEY_ORDER,
  LIFECYCLES,
  MSL_LEVELS,
  PACKAGINGS,
  QUALIFICATIONS,
  SUPPLIER_IDS,
  compareRefs,
  refPrefix,
  type Alternate,
  type Lifecycle,
  type ManifestFinding,
  type PartEntry,
  type PartsManifest,
  type SupplierPart,
} from './manifest.js';
import { resolveParts } from './resolve.js';
import { sameQuantity } from './units.js';

/** One field of an alternate against the part it stands in for. */
export interface FieldComparison extends Comparison {
  field: string;
}

export interface AlternateRecord extends Alternate {
  /** Every field the part or the alternate states, by the registry's rules. */
  comparison: FieldComparison[];
}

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
  /** Not fitted: full data, nothing ordered. */
  dnp: boolean;
  /** The LCSC catalog number, normalized (`C25804`), from a jlcpcb or lcsc supplier entry. */
  lcsc: string | null;
  suppliers: SupplierPart[];
  alternates: AlternateRecord[];
  singleSource: string | null;
  /** Spec fields that parsed, by field name, with their base-unit values. */
  specs: Record<string, SpecValue>;
  tempRange: SpecValue | null;
  qualifications: string[];
  msl: string | null;
  rohs: boolean | null;
  lifecycle: Lifecycle | null;
}

export interface PartDataReport {
  version: number;
  records: PartRecord[];
  /** Wrong data: blocks the export, always. */
  errors: ManifestFinding[];
  /** Missing data: blocks the export unless `--allow-incomplete`. */
  gaps: ManifestFinding[];
  /** Suspicious data that can be right: blocks nothing. */
  warnings: ManifestFinding[];
}

/** Common fields every orderable part needs in a version 2 manifest, in report order. */
export const COMMON_REQUIRED = ['category', 'mpn', 'manufacturer', 'footprint', 'suppliers', 'alternates'] as const;

/** The fields every category shares that a rule compares, read like any spec. */
export const TEMP_RANGE: FieldSpec = { name: 'tempRange', label: 'temperature range', type: { kind: 'range', unit: '°C' }, rule: 'contains', example: '-40°C..125°C' };
export const QUALIFICATION_SET: FieldSpec = { name: 'qualifications', label: 'qualifications', type: { kind: 'text', set: true, covers: qualifies }, rule: 'contains', example: 'AEC-Q200-G1' };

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

/** A string that stands for "no value yet": missing data is an absent key, never a word that looks like one (#535). */
export const isPlaceholder = (s: string): boolean => isPlaceholderCell(s) || /^unknown$/i.test(s.trim());

const within = (list: readonly string[], v: string): boolean => list.includes(v);

/**
 * Read an entry's (or an alternate's) specs: unknown keys and unreadable
 * values go to `err`, the rest come back. `part` is what an alternate leaves to
 * the part it replaces: its type and its rating.
 */
function readSpecs(raw: Record<string, string>, category: PartCategory, where: string, err: (d: string) => void, part: Record<string, SpecValue> = {}): Record<string, SpecValue> {
  const specs: Record<string, SpecValue> = {};
  const known = fieldsOf(category).map((x) => x.name);
  for (const [name, text] of Object.entries(raw)) {
    const field = fieldOf(category, name);
    if (!field) {
      err(`"${where}specs.${name}" is not a ${category} field${suggest(name, known)}; ${category} fields: ${known.join(', ') || 'none'}`);
      continue;
    }
    if (isPlaceholder(text)) {
      err(`${where}specs.${name}: "${text}" is a placeholder; leave the field out until it is known`);
      continue;
    }
    const parsed = parseField(field, text);
    const ac = parsed.ok ? undefined : fieldOf(category, `${name}Ac`);
    if (parsed.ok) specs[name] = parsed.value;
    else if (ac && parseField(ac, text).ok) err(`${where}specs.${name}: "${text}" is an AC rating; write it as specs.${ac.name}`);
    else err(`${where}specs.${name}: ${parsed.reason}`);
  }
  const { primary, discriminator, negative = [] } = REGISTRY[category];
  const rating = primary ? (specs[primary] ?? part[primary])?.value : undefined;
  const kind = discriminator ? (specs[discriminator] ?? part[discriminator])?.text : undefined;
  for (const [name, v] of Object.entries(specs)) {
    // ±0.25pF on 4.7pF is ±5.3%: one measure, so either way of writing it compares
    if (v.absolute !== undefined && rating) specs[name] = { ...v, value: Number(((v.absolute / rating) * 100).toPrecision(12)) };
    if (kind !== undefined && isNegative(v) && !negative.includes(kind)) err(`${where}specs.${name}: "${v.raw}" has a minus sign, which only ${negative.join(', ')} ratings carry`);
  }
  return specs;
}

/** The values a kind of part allows: an `mlcc`'s dielectric is a ceramic class, a tantalum's case has a height code. */
function fitsKind(specs: Record<string, SpecValue>, category: PartCategory, kind: string | undefined, err: (d: string) => void): void {
  const when = whenOf(category, kind);
  const of = `${REGISTRY[category].discriminator} ${kind}`;
  for (const [name, shape] of Object.entries(when?.shape ?? {})) {
    const v = specs[name];
    if (v && !shape.match.test(v.text)) err(`specs.${name}: "${v.raw}" is not a ${name} of ${of}; write it like ${shape.example}`);
  }
  for (const [name, allowed] of Object.entries(when?.restrict ?? {})) {
    const v = specs[name];
    if (v && !allowed.includes(v.text)) err(`specs.${name}: ${v.text} is not a ${name} of ${of}; use one of ${allowed.join(', ')}`);
  }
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

const setValue = (list: readonly string[]): SpecValue | undefined => (list.length ? { raw: list.join(', '), text: list.join(', ') } : undefined);

/** The structured view and findings for a manifest. Empty findings for a version 1 manifest. */
export function checkPartData(manifest: PartsManifest): PartDataReport {
  const errors: ManifestFinding[] = [];
  const gaps: ManifestFinding[] = [];
  const warnings: ManifestFinding[] = [];
  const v2 = manifest.version >= 2;
  const resolved = resolveParts(manifest);
  const records: PartRecord[] = [];
  const statements: Statement[] = [];

  // what the board needs of every part (design D11)
  const reqErr = (detail: string): void => void errors.push({ detail: `requirements: ${detail}` });
  const needRange = readTempRange(manifest.requirements?.tempRange, '', reqErr);
  const needQuals = readQualifications(manifest.requirements?.qualifications, '', reqErr);
  const needRohs = manifest.requirements?.rohs === true;

  for (const [i, e] of manifest.parts.entries()) {
    const r = resolved[i]!;
    const ref = e.ref;
    const err = (detail: string): void => void errors.push({ ref, detail: `${ref}: ${detail}` });
    const gap = (detail: string): void => void gaps.push({ ref, detail: `${ref}: ${detail}` });
    const warn = (detail: string): void => void warnings.push({ ref, detail: `${ref}: ${detail}` });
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

    if (v2) placeholders(e, err);

    // suppliers: known ids, real LCSC numbers, one number per supplier
    const suppliers = e.suppliers ?? [];
    let lcsc: string | null = null;
    const bySupplier = new Map<string, string>();
    for (const s of suppliers) {
      if (!within(SUPPLIER_IDS, s.supplier)) {
        err(`unknown supplier "${s.supplier}"${suggest(s.supplier, SUPPLIER_IDS)}; use one of ${SUPPLIER_IDS.join(', ')}`);
        continue;
      }
      if (s.packaging !== undefined && !within(PACKAGINGS, s.packaging)) err(`unknown packaging "${s.packaging}"${suggest(s.packaging, PACKAGINGS)}; use one of ${PACKAGINGS.join(', ')}`);
      if (isPlaceholder(s.partNumber)) continue; // reported above
      if (LCSC_SUPPLIERS.has(s.supplier)) {
        const number = lcscNumber(s.partNumber);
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
        if (prev && prev !== s.partNumber) err(`two different ${s.supplier} part numbers, ${prev} and ${s.partNumber}`);
        bySupplier.set(s.supplier, s.partNumber);
      }
    }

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
        const inValue = ratingsInValue(category, e.value);
        if (inValue.length && !inValue.some((v) => sameQuantity(v, own.value!))) {
          err(`value "${e.value}" and specs.${primary} "${own.raw}" disagree; the sheet and the order would name different parts`);
        }
      }
    }
    const kind = spec?.discriminator ? specs[spec.discriminator]?.text : undefined;
    if (category) fitsKind(specs, category, kind, err);

    // common fields (design D10)
    const tempRange = readTempRange(e.tempRange, '', err);
    const qualifications = readQualifications(e.qualifications, '', err);
    if (e.msl !== undefined && !within(MSL_LEVELS, e.msl.toLowerCase())) err(`msl "${e.msl}" is not a moisture sensitivity level; use one of ${MSL_LEVELS.join(', ')}`);
    if (e.lifecycle) {
      const { status, asOf } = e.lifecycle;
      if (!within(LIFECYCLES, status)) err(`lifecycle status "${status}" is not known${suggest(status, LIFECYCLES)}; use one of ${LIFECYCLES.join(', ')}`);
      else if (status === 'obsolete') err('lifecycle is obsolete; choose a part that is still made');
      else if (status !== 'active') warn(`lifecycle is ${status} (${status === 'ltb' ? 'last-time buy' : 'not recommended for new designs'}); plan a replacement`);
      if (asOf !== undefined && !isDay(asOf)) err(`lifecycle.asOf "${asOf}" is not a date; write it like 2026-12-01`);
    }

    // alternates: another maker's part, no worse than this one wherever it says
    const alternates: AlternateRecord[] = [];
    for (const a of e.alternates ?? []) {
      const name = `alternate ${a.manufacturer} ${a.mpn}`;
      // another maker's part may carry the same number (a 2N7002); with no maker stated here, that is a gap below, not a fault
      if (e.mpn && e.manufacturer && mpnKey(a.mpn) === mpnKey(e.mpn) && sameManufacturer(a.manufacturer, e.manufacturer)) {
        err(`${name} is the part itself; an alternate is another maker's part`);
      }
      const altErr = (d: string): void => err(`${name}: ${d}`);
      const altSpecs = category ? readSpecs(a.specs ?? {}, category, '', altErr, specs) : {};
      if (category) fitsKind(altSpecs, category, (spec!.discriminator && altSpecs[spec!.discriminator]?.text) || kind, altErr);
      const altRange = readTempRange(a.tempRange, '', altErr);
      const altQuals = readQualifications(a.qualifications, '', altErr);
      const comparison: FieldComparison[] = [];
      const compare = (field: FieldSpec, original: SpecValue | undefined, substitute: SpecValue | undefined): void => {
        if (!original && !substitute) return;
        const c = compareSpec(field, original, substitute);
        comparison.push({ field: field.name, ...c });
        if (c.result === 'mismatch') altErr(`${field.label}: ${c.reason}`);
      };
      for (const field of category ? fieldsOf(category) : []) compare(field, specs[field.name], altSpecs[field.name]);
      compare(TEMP_RANGE, tempRange ?? undefined, altRange ?? undefined);
      compare(QUALIFICATION_SET, setValue(qualifications), setValue(altQuals));
      alternates.push({ ...a, comparison });
      if (category) statements.push({ ref, name, alternate: true, key: alternateKey(a), category, specs: altSpecs, tempRange: altRange });
    }
    if (e.singleSource && alternates.length) err(`"singleSource" says there is no alternate, but ${alternates.length} ${alternates.length === 1 ? 'is' : 'are'} listed; keep one or the other`);

    for (const k of e.unknownKeys ?? []) err(`unknown field "${k}"${suggest(k, ENTRY_KEY_ORDER)}; it is ignored, so whatever it was meant to say is lost`);
    if (e.noPart && (suppliers.length || alternates.length || e.manufacturer)) {
      err(`"noPart" is true but the entry names ${suppliers.length ? 'suppliers' : alternates.length ? 'alternates' : 'a manufacturer'}; a board feature has nothing to buy`);
    }

    // completeness: what an orderable part must say (a board feature is exempt)
    if (v2 && !e.noPart) {
      if (!category && e.category === undefined) gap(`no "category" and prefix ${prefix || '(none)'} does not imply one; give one of ${CATEGORIES.join(', ')}`);
      if (!e.mpn) gap('no "mpn"; give the manufacturer part number');
      if (!e.manufacturer) gap('no "manufacturer"; name who makes the part (it goes on the distributor carts)');
      if (!r.offBoard && !r.footprint) gap('no "footprint"; give the installed footprint id, or "package" for a passive');
      if (!suppliers.length) gap('no "suppliers"; give at least one, like {"supplier": "lcsc", "partNumber": "C25804"}');
      if (!alternates.length && !e.singleSource) gap('no "alternates"; give a second source {"manufacturer", "mpn"}, or "singleSource" with the reason there is none');
      else if (alternates.length && e.manufacturer && alternates.every((a) => sameManufacturer(a.manufacturer, e.manufacturer!))) {
        gap(`no "alternates" from another manufacturer: ${[...new Set(alternates.map((a) => a.manufacturer))].join(', ')} and ${e.manufacturer} are the same manufacturer, so a shortage takes out both; add another maker's part, or "singleSource" instead`);
      }
      if (category) {
        const who = kind === undefined ? `a ${category}` : `a ${category} of ${spec!.discriminator} ${kind}`;
        const base = new Set(spec!.required.map((x) => x.name));
        for (const field of requiredFields(category, kind)) {
          if (!(field.name in stated)) gap(`no specs.${field.name} (${field.label}); ${base.has(field.name) ? `a ${category}` : who} needs it, like "${field.example}"`);
        }
        for (const set of oneOfSets(category, kind)) {
          const by = spec!.oneOf?.includes(set) ? `a ${category}` : who;
          if (!set.some((n) => n in stated)) gap(`no ${set.map((n) => `specs.${n}`).join(' or ')}; ${by} needs at least one, like "${fieldOf(category, set[0]!)!.example}"`);
        }
      }
      if (needRange) {
        if (e.tempRange === undefined) gap(`no "tempRange"; the project requires ${needRange.raw}`);
        else if (tempRange && compareSpec(TEMP_RANGE, needRange, tempRange).result === 'mismatch') {
          err(`tempRange ${tempRange.raw} does not cover the product's range, ${needRange.raw}`);
        }
      }
      const lacking = needQuals.filter((q) => qualificationApplies(q, category) && !meetsQualification(qualifications, q, category));
      if (lacking.length) gap(`no ${lacking.join(', ')} in "qualifications"; the project requires ${lacking.length === 1 ? 'it' : 'them'}`);
      if (needRohs && e.rohs !== true) {
        if (e.rohs === false) err('"rohs" is false; the project requires RoHS parts');
        else gap('no "rohs"; the project requires RoHS parts');
      }
    }

    if (category && e.mpn && e.manufacturer && !e.noPart) statements.push({ ref, name: `${e.manufacturer} ${e.mpn}`, alternate: false, key: alternateKey({ manufacturer: e.manufacturer, mpn: e.mpn }), category, specs, tempRange });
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
      dnp: e.dnp === true,
      lcsc,
      suppliers,
      alternates,
      singleSource: e.singleSource ?? null,
      specs,
      tempRange,
      qualifications,
      msl: e.msl ?? null,
      rohs: e.rohs ?? null,
      lifecycle: e.lifecycle ?? null,
    });
  }
  // an AEC standard asks nothing of the parts another one covers: say so rather than pass them in silence
  const asked = needQuals.filter((q) => q.startsWith('AEC-'));
  const missed = asked.length ? records.filter((r) => r.category && !r.noPart && REGISTRY[r.category].aec && !asked.some((q) => qualificationApplies(q, r.category))) : [];
  if (missed.length) {
    const others = [...new Set(missed.flatMap((r) => REGISTRY[r.category!].aec!))].sort();
    warnings.push({ detail: `requirements: ${asked.join(', ')} ${asked.length === 1 ? 'does' : 'do'} not cover ${missed.map((r) => r.ref).sort(compareRefs).join(', ')}; add ${others.join(' and ')} to ask for ${missed.length === 1 ? 'its' : 'their'} automotive grade` });
  }
  if (v2) {
    crossEntry(records, errors, warnings);
    alternatesAgree(statements, errors);
  }
  return { version: manifest.version, records, errors, gaps, warnings };
}

/** Placeholder words in the fields an order is built from (design D16). Specs are checked where they are read. */
function placeholders(e: PartEntry, err: (d: string) => void): void {
  const look = (name: string, v: string | undefined): void => {
    if (v !== undefined && isPlaceholder(v)) err(`${name} "${v}" is a placeholder; leave the field out until it is known`);
  };
  for (const k of ['mpn', 'manufacturer', 'footprint', 'singleSource'] as const) look(`"${k}"`, e[k]);
  // the order file would strip these, so two entries could be one order line and two parts here
  const bare = (name: string, v: string | undefined): void => {
    if (v !== undefined && !isPlaceholder(v) && mpnKey(orderableMpn(v)) !== mpnKey(v)) err(`${name} "${v}" is more than a part number; write "${orderableMpn(v)}", and say whether it was checked with "verified"`);
  };
  bare('"mpn"', e.mpn);
  for (const a of e.alternates ?? []) bare('alternate "mpn"', a.mpn);
  for (const s of e.suppliers ?? []) look(`${s.supplier} part number`, s.partNumber);
  for (const a of e.alternates ?? []) {
    look('alternate "mpn"', a.mpn);
    look('alternate "manufacturer"', a.manufacturer);
  }
}

function isDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

/** Records under a key, in first-seen order. */
function groups<T>(records: readonly T[], key: (r: T) => string | null): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of records) {
    const k = key(r);
    if (k === null) continue;
    const g = m.get(k);
    if (g) g.push(r);
    else m.set(k, [r]);
  }
  return m;
}

/**
 * Entries that name one part must describe one part (design D12). A field only
 * one of them states is missing data, which is the gap rule's business; a
 * field both state differently is an error, because the export would order one
 * of the two under both refdes.
 */
function crossEntry(records: readonly PartRecord[], errors: ManifestFinding[], warnings: ManifestFinding[]): void {
  const bought = records.filter((r) => !r.noPart).sort((a, b) => compareRefs(a.ref, b.ref));
  const parts = bought.filter((r) => r.mpn && !isPlaceholder(r.mpn));
  // one part: the same MPN, or the same LCSC number where an MPN is missing to tell them apart
  const oneMpn = [...groups(parts, (r) => mpnKey(r.mpn!)).values()].map((same) => ({ same, by: `MPN ${same[0]!.mpn}` }));
  const oneLcsc = [...groups(bought, (r) => r.lcsc)].filter(([, same]) => same.some((r) => !parts.includes(r))).map(([lcsc, same]) => ({ same, by: `LCSC number ${lcsc}` }));
  for (const { same, by } of [...oneMpn, ...oneLcsc]) {
    if (same.length < 2) continue;
    const agree = <T>(field: string, of: (r: PartRecord) => T | null | undefined, eq: (a: T, b: T) => boolean, show: (v: T) => string): void => {
      const stating = same.flatMap((r) => {
        const v = of(r);
        return v === null || v === undefined ? [] : [{ ref: r.ref, v }];
      });
      const first = stating[0];
      const other = first && stating.find((x) => !eq(first.v, x.v));
      if (first && other) {
        errors.push({
          ref: other.ref,
          detail: `${first.ref} and ${other.ref} are one part (${by}) but disagree on ${field}: ${show(first.v)} and ${show(other.v)}`,
        });
      }
    };
    const text = (v: string): string => v;
    const exact = (a: string, b: string): boolean => a === b;
    const list = (v: string[]): string => v.join(', ');
    const sameSet = (a: string[], b: string[]): boolean => [...a].sort().join('\0') === [...b].sort().join('\0');
    agree('manufacturer', (r) => r.manufacturer, sameManufacturer, text);
    agree('category', (r) => r.category as string | null, exact, text);
    agree(
      'value',
      (r) => {
        const read = r.category ? ratingsInValue(r.category, r.value) : [];
        return read.length ? { text: r.value, read } : null;
      },
      (a, b) => a.read.some((x) => b.read.some((y) => sameQuantity(x, y))),
      (v) => v.text,
    );
    // one part does go on two land patterns (hand-solder pads, a TO-220 standing or lying), and each is its own line on the JLCPCB file
    const placed = same.filter((r) => r.footprint);
    const apart = placed.find((r) => r.footprint !== placed[0]!.footprint);
    if (apart) warnings.push({ ref: apart.ref, detail: `${placed[0]!.ref} and ${apart.ref} are one part (${by}) on two footprints, ${placed[0]!.footprint} and ${apart.footprint}; check that it fits both` });
    for (const name of new Set(same.flatMap((r) => Object.keys(r.specs)))) agree(`specs.${name}`, (r) => r.specs[name], sameSpec, (v) => v.raw);
    agree('tempRange', (r) => r.tempRange, sameSpec, (v) => v.raw);
    agree('qualifications', (r) => (r.qualifications.length ? r.qualifications : null), sameSet, list);
    agree('LCSC number', (r) => r.lcsc, exact, text);
    for (const s of ['digikey', 'mouser']) agree(`${s} part number`, (r) => r.suppliers.find((x) => x.supplier === s)?.partNumber, exact, text);
    agree(
      'alternates',
      (r) => (r.alternates.length ? r.alternates : null),
      (a, b) => sameSet(a.map(alternateKey), b.map(alternateKey)),
      (v) => v.map((a) => `${a.manufacturer} ${a.mpn}`).join('; '),
    );
  }

  // JLCPCB places by the LCSC number and ignores the MPN: one number on two MPNs orders one of them twice (#535)
  for (const [lcsc, same] of groups(parts, (r) => r.lcsc)) {
    const other = same.find((r) => mpnKey(r.mpn!) !== mpnKey(same[0]!.mpn!));
    if (other) {
      errors.push({
        ref: other.ref,
        detail: `${same[0]!.ref} (${same[0]!.mpn}) and ${other.ref} (${other.mpn}) have the same LCSC number ${lcsc} but different MPNs; JLCPCB would place one part on both`,
      });
    }
  }

  for (const alike of groups(parts, (r) => lookalikeKey(r.mpn!)).values()) {
    const other = alike.find((r) => mpnKey(r.mpn!) !== mpnKey(alike[0]!.mpn!));
    if (other) {
      warnings.push({
        ref: other.ref,
        detail: `${alike[0]!.ref} (${alike[0]!.mpn}) and ${other.ref} (${other.mpn}) have MPNs that differ only in O/0 or I/1/L; check neither is a typo`,
      });
    }
  }
}

/** What one place in the manifest says about one maker's part. */
interface Statement {
  ref: string;
  /** How to name it: the alternate, or the part itself. */
  name: string;
  alternate: boolean;
  key: string;
  category: PartCategory;
  specs: Record<string, SpecValue>;
  tempRange: SpecValue | null;
}

/**
 * An alternate named in two entries, or named in one and used as the part in
 * another, has one set of ratings. Ratings under different conditions, or a
 * tolerance whose percentage is unknown, do not contradict each other. Two
 * entries for one part are `crossEntry`'s business.
 */
function alternatesAgree(statements: readonly Statement[], errors: ManifestFinding[]): void {
  const apart = (a: SpecValue, b: SpecValue): boolean => sameConditions(a, b) && (a.value === undefined) === (b.value === undefined) && !sameSpec(a, b);
  for (const same of groups(statements, (s) => s.key).values()) {
    const seen = new Set<string>();
    same.sort((a, b) => compareRefs(a.ref, b.ref)).forEach((b, i) => {
      for (const a of same.slice(0, i)) {
        if (a.category !== b.category || !(a.alternate || b.alternate) || (a.ref === b.ref && a.alternate !== b.alternate)) continue;
        const pairs: [string, SpecValue | null | undefined, SpecValue | null | undefined][] = [...Object.keys(a.specs).map((n): [string, SpecValue | undefined, SpecValue | undefined] => [`specs.${n}`, a.specs[n], b.specs[n]]), ['tempRange', a.tempRange, b.tempRange]];
        for (const [field, x, y] of pairs) {
          if (!x || !y || seen.has(field) || !apart(x, y)) continue;
          seen.add(field);
          errors.push({ ref: b.ref, detail: `${a.ref} (${a.name}) and ${b.ref} (${b.name}) describe one part but disagree on ${field}: ${x.raw} and ${y.raw}` });
        }
      }
    });
  }
}

const alternateKey = (a: Pick<Alternate, 'manufacturer' | 'mpn'>): string => `${manufacturerKey(a.manufacturer)}\0${mpnKey(a.mpn)}`;

function describePrefix(prefix: string): string {
  const c = inferCategory(prefix);
  return c ? `a ${c}` : 'not that';
}
