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
  DIGIT_COMMA,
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
  specsFromDesign,
} from './categories.js';
import { compareSpec, type Comparison } from './compare.js';
import { lookalikeKey, manufacturerKey, mpnKey, sameManufacturer } from './manufacturers.js';
import {
  COMPONENT_KEYS,
  ENTRY_KEY_ORDER,
  LIFECYCLES,
  MSL_LEVELS,
  PACKAGINGS,
  QUALIFICATIONS,
  SUPPLIER_IDS,
  compareRefs,
  refPrefix,
  type Alternate,
  type Component,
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
  /** The component this entry names. */
  component: string | null;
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
  /** Spec fields that parsed, by field name, with their base-unit values; `from` marks one read from the design. */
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
export const COMMON_REQUIRED = ['component', 'category', 'mpn', 'manufacturer', 'footprint', 'suppliers', 'alternates'] as const;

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
const NO_FOOTPRINT = 'no "footprint"; give the installed footprint id, or "package" for a passive';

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

/** A finding before it is worded: what is wrong, where, and on which component. */
interface Raw {
  ref: string;
  component?: string;
  text: string;
  missing?: string;
}

/** `C1`, or every refdes that shares the component, so one fault in a part used 40 times is one finding. */
function whose(refs: readonly string[], component: string | undefined): string {
  if (refs.length === 1 || component === undefined) return refs[0]!;
  return `${listRefs(refs)} (component "${component}")`;
}
export const listRefs = (refs: readonly string[]): string => (refs.length > 4 ? `${refs.slice(0, 3).join(', ')} and ${refs.length - 3} more` : refs.join(', '));

/** The findings worded, those that say one thing of one component joined into one. */
function worded(raw: readonly Raw[]): ManifestFinding[] {
  const same = groups(raw, (r) => (r.component === undefined ? `\0${r.ref}\0${r.text}` : `${r.component}\0${r.text}`));
  return [...same.values()].map((g) => {
    const { component, text, missing } = g[0]!;
    const refs = [...new Set(g.map((r) => r.ref))].sort(compareRefs);
    return { ref: refs[0]!, ...(refs.length > 1 ? { refs } : {}), ...(missing ? { missing } : {}), detail: `${whose(refs, component)}: ${text}` };
  });
}

/** How many gaps there are of each kind, most first: `6 alternates, 4 suppliers, 2 specs.tolerance`. */
export function gapCounts(gaps: readonly ManifestFinding[]): string {
  return [...groups(gaps, (g) => g.missing ?? 'other')]
    .map(([kind, g]): [string, number] => [kind, g.length])
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([kind, n]) => `${n} ${kind}`)
    .join(', ');
}

const setValue = (list: readonly string[]): SpecValue | undefined => (list.length ? { raw: list.join(', '), text: list.join(', ') } : undefined);

/** The structured view and findings for a manifest. Empty findings for a version 1 manifest. */
export function checkPartData(manifest: PartsManifest): PartDataReport {
  const board: ManifestFinding[] = [];
  const raw = { errors: [] as Raw[], gaps: [] as Raw[], warnings: [] as Raw[] };
  const components = manifest.components ?? {};
  const v2 = manifest.version >= 2;
  const resolved = resolveParts(manifest);
  const records: PartRecord[] = [];
  const statements: Statement[] = [];

  // what the board needs of every part (design D11)
  const reqErr = (detail: string): void => void board.push({ detail: `requirements: ${detail}` });
  const needRange = readTempRange(manifest.requirements?.tempRange, '', reqErr);
  const needQuals = readQualifications(manifest.requirements?.qualifications, '', reqErr);
  const needRohs = manifest.requirements?.rohs === true;

  for (const [i, e] of manifest.parts.entries()) {
    const r = resolved[i]!;
    const ref = e.ref;
    const known = e.component !== undefined && Object.hasOwn(components, e.component);
    const on = known ? { ref, component: e.component! } : { ref };
    // a placeholder is reported as one (design D16), not again as an unreadable value
    const real = (v: string | undefined): string | undefined => (v2 && v !== undefined && isPlaceholder(v) ? undefined : v);
    const err = (text: string): void => void raw.errors.push({ ...on, text });
    const gap = (missing: string, text: string): void => void raw.gaps.push({ ...on, text, missing });
    const warn = (text: string): void => void raw.warnings.push({ ...on, text });
    const prefix = refPrefix(ref);

    // category: stated, or inferred from an unambiguous prefix
    let category: PartCategory | null = null;
    let categorySource: PartRecord['categorySource'] = null;
    if (real(e.category) !== undefined && e.category !== undefined) {
      if (!isCategory(e.category)) err(`unknown category "${e.category}"${suggest(e.category, CATEGORIES)}; use one of ${CATEGORIES.join(', ')}`);
      else if (!categoryFitsPrefix(e.category, prefix)) {
        err(`category "${e.category}" does not fit refdes prefix ${prefix} (a ${prefix} part is ${describePrefix(prefix)}); fix the category, or use "other" for a part the prefix does not describe`);
      } else {
        category = e.category;
        categorySource = 'stated';
      }
    } else if (v2 && e.category === undefined) {
      const inferred = inferCategory(prefix);
      if (inferred) {
        category = inferred;
        categorySource = 'inferred';
      }
    }

    if (e.component !== undefined && !known) err(`component "${e.component}" is not in "components"${suggest(e.component, Object.keys(components))}`);
    if (e.misplacedKeys?.length) {
      const keys = e.misplacedKeys.map((k) => `"${k}"`).join(', ');
      err(`${keys} ${e.misplacedKeys.length === 1 ? 'is' : 'are'} read from the part's component, not from the entry; move ${e.misplacedKeys.length === 1 ? 'it' : 'them'} to components["${e.component ?? '<id>'}"]${e.component === undefined ? ' and name it in "component"' : ''}`);
    }
    if (v2) placeholders(e, err);

    // suppliers: known ids, real LCSC numbers, one number per supplier
    const suppliers = e.suppliers ?? [];
    let lcsc: string | null = null;
    const bySupplier = new Map<string, string>();
    for (const s of suppliers) {
      if (!within(SUPPLIER_IDS, s.supplier)) {
        if (real(s.supplier) === undefined) continue; // reported as a placeholder
        err(`unknown supplier "${s.supplier}"${suggest(s.supplier, SUPPLIER_IDS)}; use one of ${SUPPLIER_IDS.join(', ')}`);
        continue;
      }
      if (real(s.packaging) !== undefined && !within(PACKAGINGS, s.packaging!)) err(`unknown packaging "${s.packaging}"${suggest(s.packaging!, PACKAGINGS)}; use one of ${PACKAGINGS.join(', ')}`);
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
      // what the design states is the part's unless the component says it too, and then the two must agree (design D21)
      const design = v2 ? specsFromDesign(category, e.value, r.offBoard ? null : r.footprint) : {};
      specs = { ...design, ...readSpecs(stated, category, '', err, design) };
      for (const [name, v] of Object.entries(design)) {
        const own = specs[name];
        if (v.from === 'footprint' && own && own !== v && !sameSpec(own, v)) err(`specs.${name} "${own.raw}" and footprint ${r.footprint}, which is ${name} ${v.raw}, disagree`);
      }
      // the value drawn on the sheet and the spec must name the same part
      const primary = spec!.primary;
      const own = primary ? specs[primary] : undefined;
      if (v2 && primary && DIGIT_COMMA.test(e.value)) {
        const field = fieldOf(category, primary)!;
        err(`value "${e.value}" has a comma between digits, which can be a decimal point or a thousands separator, so its ${field.label} cannot be read; write it without a comma, like "${field.example}", here and on the schematic`);
      }
      if (primary && own?.value !== undefined && !own.from) {
        const inValue = ratingsInValue(category, e.value);
        if (inValue.length && !inValue.some((v) => sameQuantity(v, own.value!))) {
          err(`value "${e.value}" and specs.${primary} "${own.raw}" disagree; the sheet and the order would name different parts`);
        }
      }
    }
    const kind = spec?.discriminator ? specs[spec.discriminator]?.text : undefined;
    if (category) fitsKind(specs, category, kind, err);

    // common fields (design D10)
    const tempRange = readTempRange(real(e.tempRange), '', err);
    const qualifications = readQualifications(e.qualifications?.filter((q) => real(q) !== undefined), '', err);
    if (real(e.msl) !== undefined && !within(MSL_LEVELS, e.msl!.toLowerCase())) err(`msl "${e.msl}" is not a moisture sensitivity level; use one of ${MSL_LEVELS.join(', ')}`);
    if (e.lifecycle) {
      const { status, asOf } = e.lifecycle;
      if (real(status) === undefined) {
        // reported as a placeholder
      } else if (!within(LIFECYCLES, status)) err(`lifecycle status "${status}" is not known${suggest(status, LIFECYCLES)}; use one of ${LIFECYCLES.join(', ')}`);
      else if (status === 'obsolete') err('lifecycle is obsolete; choose a part that is still made');
      else if (status !== 'active') warn(`lifecycle is ${status} (${status === 'ltb' ? 'last-time buy' : 'not recommended for new designs'}); plan a replacement`);
      if (real(asOf) !== undefined && !isDay(asOf!)) err(`lifecycle.asOf "${asOf}" is not a date; write it like 2026-12-01`);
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
      const altRange = readTempRange(real(a.tempRange), '', altErr);
      const altQuals = readQualifications(a.qualifications?.filter((q) => real(q) !== undefined), '', altErr);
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
      if (category) statements.push({ ref, component: e.component ?? ref, name, alternate: true, key: alternateKey(a), category, specs: altSpecs, tempRange: altRange });
    }
    if (e.singleSource && alternates.length) err(`"singleSource" says there is no alternate, but ${alternates.length} ${alternates.length === 1 ? 'is' : 'are'} listed; keep one or the other`);

    for (const k of e.unknownKeys ?? []) err(`unknown field "${k}"${suggest(k, [...ENTRY_KEY_ORDER, ...COMPONENT_KEYS])}; it is ignored, so whatever it was meant to say is lost`);
    for (const k of known ? (components[e.component!]!.unknownKeys ?? []) : []) {
      err(`unknown field "${k}"${within(ENTRY_KEY_ORDER, k) ? ' on a component; it belongs on the entry, since it is about one place on the board' : `${suggest(k, COMPONENT_KEYS)}; it is ignored, so whatever it was meant to say is lost`}`);
    }
    if (e.noPart && e.component !== undefined) err(`"noPart" is true but the entry names component "${e.component}"; a board feature has nothing to buy`);

    // completeness: what an orderable part must say (a board feature is exempt)
    if (v2 && !e.noPart && isPlaceholder(e.value)) gap('value', `no "value"; write the value drawn on the schematic, like "10k" or the part number`);
    if (v2 && !e.noPart && e.component === undefined) {
      gap('component', 'no "component"; name the part fitted here by its id in "components"');
      if (!r.offBoard && !r.footprint) gap('footprint', NO_FOOTPRINT);
    } else if (v2 && !e.noPart && known) {
      if (!category && e.category === undefined) gap('category', `no "category" and prefix ${prefix || '(none)'} does not imply one; give one of ${CATEGORIES.join(', ')}`);
      if (!e.mpn) gap('mpn', 'no "mpn"; give the manufacturer part number');
      if (!e.manufacturer) gap('manufacturer', 'no "manufacturer"; name who makes the part (it goes on the distributor carts)');
      if (!r.offBoard && !r.footprint) gap('footprint', NO_FOOTPRINT);
      if (!suppliers.length) gap('suppliers', 'no "suppliers"; give at least one, like {"supplier": "lcsc", "partNumber": "C25804"}');
      if (!alternates.length && !e.singleSource) gap('alternates', 'no "alternates"; give a second source {"manufacturer", "mpn"}, or "singleSource" with the reason there is none');
      else if (alternates.length && e.manufacturer && alternates.every((a) => sameManufacturer(a.manufacturer, e.manufacturer!))) {
        gap('alternates', `no "alternates" from another manufacturer: ${[...new Set(alternates.map((a) => a.manufacturer))].join(', ')} and ${e.manufacturer} are the same manufacturer, so a shortage takes out both; add another maker's part, or "singleSource" instead`);
      }
      if (category) {
        const who = kind === undefined ? `a ${category}` : `a ${category} of ${spec!.discriminator} ${kind}`;
        const base = new Set(spec!.required.map((x) => x.name));
        for (const field of requiredFields(category, kind)) {
          if (!(field.name in stated) && !specs[field.name]) gap(`specs.${field.name}`, `no specs.${field.name} (${field.label}); ${base.has(field.name) ? `a ${category}` : who} needs it, like "${field.example}"`);
        }
        for (const set of oneOfSets(category, kind)) {
          const by = spec!.oneOf?.includes(set) ? `a ${category}` : who;
          if (!set.some((n) => n in stated)) gap(set.map((n) => `specs.${n}`).join('/'), `no ${set.map((n) => `specs.${n}`).join(' or ')}; ${by} needs at least one, like "${fieldOf(category, set[0]!)!.example}"`);
        }
      }
      // a part that is not fitted is not ordered, so what the product needs asks nothing of it (design D11, D18)
      if (needRange && !e.dnp) {
        if (e.tempRange === undefined) gap('tempRange', `no "tempRange"; the project requires ${needRange.raw}`);
        else if (tempRange && compareSpec(TEMP_RANGE, needRange, tempRange).result === 'mismatch') {
          err(`tempRange ${tempRange.raw} does not cover the product's range, ${needRange.raw}`);
        }
      }
      const lacking = e.dnp ? [] : needQuals.filter((q) => qualificationApplies(q, category) && !meetsQualification(qualifications, q, category));
      if (lacking.length) gap('qualifications', `no ${lacking.join(', ')} in "qualifications"; the project requires ${lacking.length === 1 ? 'it' : 'them'}`);
      if (needRohs && !e.dnp && e.rohs !== true) {
        if (e.rohs === false) err('"rohs" is false; the project requires RoHS parts');
        else gap('rohs', 'no "rohs"; the project requires RoHS parts');
      }
    }

    if (category && e.mpn && e.manufacturer && !e.noPart) statements.push({ ref, component: e.component ?? ref, name: `${e.manufacturer} ${e.mpn}`, alternate: false, key: alternateKey({ manufacturer: e.manufacturer, mpn: e.mpn }), category, specs, tempRange });
    records.push({
      ref,
      component: e.component ?? null,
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
  const errors = [...board, ...worded(raw.errors)];
  const gaps = worded(raw.gaps);
  const warnings = worded(raw.warnings);
  // an AEC standard asks nothing of the parts another one covers: say so rather than pass them in silence
  const asked = needQuals.filter((q) => q.startsWith('AEC-'));
  const missed = asked.length ? records.filter((r) => r.category && !r.noPart && !r.dnp && REGISTRY[r.category].aec && !asked.some((q) => qualificationApplies(q, r.category))) : [];
  if (missed.length) {
    const others = [...new Set(missed.flatMap((r) => REGISTRY[r.category!].aec!))].sort();
    // "AEC-Q200" alone is not a qualification the manifest accepts: name the graded spellings it does
    const spelled = others.map((std) => {
      const graded = QUALIFICATIONS.filter((q) => q.startsWith(`${std}-G`));
      return graded.length ? `one of ${graded[0]} to ${graded.at(-1)}` : std;
    });
    warnings.push({ detail: `requirements: ${asked.join(', ')} ${asked.length === 1 ? 'does' : 'do'} not cover ${missed.map((r) => r.ref).sort(compareRefs).join(', ')}; to ask for ${missed.length === 1 ? 'its' : 'their'} automotive grade, add ${spelled.join(' and ')}` });
  }
  if (v2) {
    crossComponent(components, records, errors, warnings);
    alternatesAgree(statements, errors);
  }
  return { version: manifest.version, records, errors, gaps, warnings };
}

/** Placeholder words in every string field of an entry and its component (design D16). Specs are checked where they are read. */
function placeholders(e: PartEntry, err: (d: string) => void): void {
  const look = (name: string, v: string | undefined): void => {
    if (v !== undefined && isPlaceholder(v)) err(`${name} "${v}" is a placeholder; leave the field out until it is known`);
  };
  // `value` is required, so an empty or placeholder one is missing data (a gap), not an error whose advice is to leave it out
  for (const k of ['group', 'libId', 'footprint', 'package', 'rationale', 'category', 'mpn', 'manufacturer', 'singleSource', 'tempRange', 'msl'] as const) look(`"${k}"`, e[k]);
  for (const q of e.qualifications ?? []) look('"qualifications"', q);
  if (e.lifecycle) for (const k of ['status', 'asOf', 'source'] as const) look(`"lifecycle.${k}"`, e.lifecycle[k]);
  // the order file would strip these, so two entries could be one order line and two parts here
  const bare = (name: string, v: string | undefined): void => {
    if (v !== undefined && !isPlaceholder(v) && mpnKey(orderableMpn(v)) !== mpnKey(v)) err(`${name} "${v}" is more than a part number; write "${orderableMpn(v)}", and say whether it was checked with "verified"`);
  };
  bare('"mpn"', e.mpn);
  for (const a of e.alternates ?? []) bare('alternate "mpn"', a.mpn);
  for (const s of e.suppliers ?? []) {
    look('supplier', s.supplier);
    look(`${s.supplier} part number`, s.partNumber);
    look(`${s.supplier} "packaging"`, s.packaging);
  }
  for (const a of e.alternates ?? []) {
    look('alternate "mpn"', a.mpn);
    look('alternate "manufacturer"', a.manufacturer);
    look('alternate "tempRange"', a.tempRange);
    for (const q of a.qualifications ?? []) look('alternate "qualifications"', q);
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
 * One part is one component (design D12): two that name one MPN, or one LCSC
 * number, are one part written twice, whatever else they say. What is left to
 * the entries of one component is the rating they draw and where they sit.
 */
function crossComponent(components: Readonly<Record<string, Component>>, records: readonly PartRecord[], errors: ManifestFinding[], warnings: ManifestFinding[]): void {
  const bought = records.filter((r) => !r.noPart && r.component !== null && Object.hasOwn(components, r.component)).sort((a, b) => compareRefs(a.ref, b.ref));
  const used = groups(bought, (r) => r.component);
  const all = Object.entries(components).map(([id, c]) => ({ id, mpn: c.mpn && !isPlaceholder(c.mpn) ? c.mpn : null, users: used.get(id) ?? [] }));
  const named = (c: (typeof all)[number]): string => `component "${c.id}"${c.users.length ? ` (${listRefs(c.users.map((r) => r.ref))})` : ''}`;
  const about = (c: (typeof all)[number]): { ref?: string } => (c.users[0] ? { ref: c.users[0].ref } : {});

  for (const c of all) {
    if (!records.some((r) => r.component === c.id)) warnings.push({ detail: `${named(c)} is used by no entry; name it in an entry's "component", or remove it` });
  }
  for (const [a, b] of pairs(groups(all, (c) => c.mpn && mpnKey(c.mpn)))) {
    errors.push({ ...about(b), detail: `${named(a)} and ${named(b)} are one part (MPN ${a.mpn}); keep one and name it in every entry` });
  }
  // JLCPCB places by the LCSC number and ignores the MPN: one number on two parts orders one of them twice (#535)
  for (const [a, b] of pairs(groups(all, (c) => c.users.find((r) => r.lcsc)?.lcsc ?? null))) {
    if (a.mpn && b.mpn && mpnKey(a.mpn) === mpnKey(b.mpn)) continue; // said above
    const lcsc = a.users[0]!.lcsc;
    errors.push({
      ...about(b),
      detail: a.mpn && b.mpn
        ? `${named(a)} and ${named(b)} have the same LCSC number ${lcsc} but different MPNs, ${a.mpn} and ${b.mpn}; JLCPCB would place one part on both`
        : `${named(a)} and ${named(b)} have the same LCSC number ${lcsc}, so they are one part; keep one and name it in every entry`,
    });
  }
  for (const [a, b] of pairs(groups(all, (c) => c.mpn && lookalikeKey(c.mpn)))) {
    if (mpnKey(a.mpn!) === mpnKey(b.mpn!)) continue;
    warnings.push({ ...about(b), detail: `${named(a)} and ${named(b)} have MPNs that differ only in O/0 or I/1/L; check neither is a typo` });
  }

  for (const [id, same] of used) {
    const rated = same.flatMap((r) => {
      const read = r.category ? ratingsInValue(r.category, r.value) : [];
      return read.length ? [{ r, read }] : [];
    });
    const odd = rated.find((x) => !x.read.some((v) => rated[0]!.read.some((w) => sameQuantity(v, w))));
    if (odd) errors.push({ ref: odd.r.ref, detail: `${rated[0]!.r.ref} and ${odd.r.ref} are one part (component "${id}") but have the values ${rated[0]!.r.value} and ${odd.r.value}; give one of them another component` });
    // the JLCPCB file's Comment column is the value text, so "10k" and "10k 1%" are two lines for one part
    const fitted = same.filter((r) => !r.dnp);
    const respelled = fitted.find((r) => r.value !== fitted[0]!.value);
    if (!odd && respelled) warnings.push({ ref: respelled.ref, detail: `${fitted[0]!.ref} and ${respelled.ref} are one part (component "${id}") but write the value as "${fitted[0]!.value}" and "${respelled.value}"; the JLCPCB file gives each its own line, so write the value the same way` });
    const kinds = same.filter((r) => r.category);
    const other = kinds.find((r) => r.category !== kinds[0]!.category);
    if (other) errors.push({ ref: other.ref, detail: `${kinds[0]!.ref} and ${other.ref} are one part (component "${id}") but read as ${kinds[0]!.category} and ${other.category}; state its "category"` });
    // one part does go on two land patterns (hand-solder pads, a TO-220 standing or lying), and each is its own line on the JLCPCB file
    const placed = same.filter((r) => r.footprint);
    const apart = placed.find((r) => r.footprint !== placed[0]!.footprint);
    if (apart) warnings.push({ ref: apart.ref, detail: `${placed[0]!.ref} and ${apart.ref} are one part (component "${id}") on two footprints, ${placed[0]!.footprint} and ${apart.footprint}; check that it fits both` });
  }
}

/** The first of each group with every other member of it. */
const pairs = <T>(m: Map<string, T[]>): [T, T][] => [...m.values()].flatMap(([first, ...rest]) => rest.map((r): [T, T] => [first!, r]));

/** What one place in the manifest says about one maker's part. */
interface Statement {
  ref: string;
  component: string;
  /** How to name it: the alternate, or the part itself. */
  name: string;
  alternate: boolean;
  key: string;
  category: PartCategory;
  specs: Record<string, SpecValue>;
  tempRange: SpecValue | null;
}

/**
 * An alternate named on two components, or named on one and itself
 * another component, has one set of ratings. Ratings under different conditions, or a
 * tolerance whose percentage is unknown, do not contradict each other. Two
 * components for one part are `crossComponent`'s business, and the entries of
 * one component state it once.
 */
function alternatesAgree(all: readonly Statement[], errors: ManifestFinding[]): void {
  const first = new Map<string, string>();
  const statements = all.filter((s) => (first.get(s.component) ?? (first.set(s.component, s.ref), s.ref)) === s.ref);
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
