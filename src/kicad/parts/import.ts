/**
 * `copperhead parts import` (change add-structured-part-specs, design D6):
 * a hand-written BOM.md, or a version 1 manifest, becomes a version 2
 * manifest. Pure: text in, manifest and findings out; the command does the I/O.
 *
 * It never guesses. A refdes cell it cannot split, a duplicate refdes, or a
 * row that cannot become an entry stops the import (nothing is written). A
 * spec it cannot read unambiguously is left out and named, so the export's
 * completeness gate then lists exactly what to fill in.
 *
 * And it proves itself: before the result is accepted, every supplier CSV
 * (JLCPCB, DigiKey, Mouser, with and without --include-unverified) built from
 * the new manifest must equal, byte for byte, the CSV the old source gives.
 * Three differences are allowed, and each is named in the notes: a grouped refdes
 * cell ("C5-C8") is read as the parts it names, which the old export left as
 * one designator; a placeholder manufacturer or footprint ("-") is left blank; and MPNs that
 * differ only in spacing share one order line.
 */

import { isPlaceholderCell } from '../../memory/bom-table.js';
import { buildExport, markdownText, orderableMpn, parseBomRecords, SUPPLIERS, type BomRow } from '../bom-export.js';
import { REGISTRY, bareRating, categoryFitsPrefix, fieldsOf, inferCategory, isCategory, parseField, sameSpec, type FieldSpec, type PartCategory, type SpecValue } from './categories.js';
import { TEMP_RANGE, isPlaceholder } from './data.js';
import { formatManifest } from './format.js';
import { PART_IDENTITY, mpnKey } from './manufacturers.js';
import { MANIFEST_VERSION, V1_KEYS, parseManifest, refPrefix, type PartsManifest } from './manifest.js';
import { manifestRows } from './rows.js';
import { renderManifest } from './render.js';

export interface ImportResult {
  /** The version 2 manifest, ready to write; null when the import stopped. */
  manifest: PartsManifest | null;
  /** JSON text of `manifest` (stable key order, two-space indent, trailing newline). */
  json: string | null;
  /** Stops the import: nothing may be written. */
  errors: string[];
  /** What the import could not fill in, by part: the manifest is written without it. */
  notes: string[];
}

const REFDES = /^[A-Za-z]+\d+[A-Za-z]?$/;
const RANGE = /^([A-Za-z]+)(\d+)\s*(?:-|–|\.\.)\s*(?:([A-Za-z]+))?(\d+)$/;
/** No sane design numbers a range of more parts than this; a larger one is a typo. */
const MAX_RANGE = 500;

/**
 * The refdes a BOM.md Refdes cell names: one, a list (`R1, R2`, `R1/R2`), or
 * a same-prefix range (`C5-C8`, `C5-8`, `SW3..SW16`). Anything else is an error.
 */
export function expandRefs(cell: string): { refs: string[] } | { error: string } {
  const text = markdownText(cell);
  const refs: string[] = [];
  // a range may carry spaces around its dash ("C5 - C8"): close them before splitting on whitespace
  for (const tok of text.replace(/\s*(-|–|\.\.)\s*/g, '$1').split(/[,\s/]+/).filter(Boolean)) {
    if (REFDES.test(tok)) {
      refs.push(tok);
      continue;
    }
    const m = RANGE.exec(tok);
    if (m) {
      const [, prefix, a, prefix2, b] = m as unknown as [string, string, string, string | undefined, string];
      if (prefix2 && prefix2.toUpperCase() !== prefix.toUpperCase()) return { error: `"${tok}" spans two prefixes` };
      const from = Number(a);
      const to = Number(b);
      if (to < from) return { error: `"${tok}" runs backwards` };
      if (to - from >= MAX_RANGE) return { error: `"${tok}" names ${to - from + 1} parts; split it` };
      for (let n = from; n <= to; n++) refs.push(`${prefix}${n}`);
      continue;
    }
    return { error: `"${tok}" is not a refdes (letters then digits, like R12)` };
  }
  return refs.length ? { refs } : { error: 'the Refdes cell is empty' };
}

/** Column headers (folded) that hold each non-export field. */
const COLUMNS = {
  rationale: ['rationale', 'notes', 'note', 'description', 'comments'],
  group: ['group', 'subsystem'],
  libId: ['symbol', 'libid'],
  digikey: ['digikey', 'digikeypartnumber', 'digikeypn', 'digikeypart', 'dkpn'],
  mouser: ['mouser', 'mouserpartnumber', 'mouserpn', 'mouserpart'],
  tempRange: ['temprange', 'temperaturerange', 'operatingtemperature', 'operatingtemp'],
  dnp: ['dnp', 'dnf', 'donotpopulate', 'donotplace', 'donotfit', 'notfitted'],
  category: ['category'],
  specs: ['specs'],
  alternates: ['alternate', 'alternates', 'backup', 'secondsource', 'altmpn'],
} as const;

const cellOf = (cells: Record<string, string>, keys: readonly string[]): string => {
  for (const k of keys) {
    const v = cells[k];
    if (v !== undefined && !isPlaceholderCell(v)) return markdownText(v);
  }
  return '';
};

/** Categories whose Value cell is usually a rating, so an unread token is worth naming. */
const RATED = new Set<PartCategory>(['capacitor', 'resistor', 'inductor', 'ferrite', 'crystal']);

/**
 * Specs for `category` from its Value cell's tokens and any column named after
 * a field. A token readable as exactly one field fills it; a token readable as
 * two (a diode's "5V": working or forward voltage?) is named, not chosen, and
 * a column and a token that disagree leave the field empty.
 */
function specsFrom(ref: string, category: PartCategory, value: string, cells: Record<string, string>, notes: string[]): Record<string, string> {
  const found = new Map<string, { raw: string; value: SpecValue; from: string }>();
  const conflicted = new Set<string>();
  const offer = (name: string, raw: string, parsed: SpecValue, from: string): void => {
    if (conflicted.has(name)) return;
    const prev = found.get(name);
    if (prev && !sameSpec(prev.value, parsed)) {
      notes.push(`${ref}: ${prev.from} says ${name} "${prev.raw}" but ${from} says "${raw}"; left empty`);
      found.delete(name);
      conflicted.add(name);
      return;
    }
    if (!prev) found.set(name, { raw, value: parsed, from });
  };
  const fields = fieldsOf(category);
  for (const field of fields) {
    const cell = cells[field.name.toLowerCase()];
    if (cell === undefined || isPlaceholder(markdownText(cell))) continue;
    const text = markdownText(cell);
    const parsed = parseField(field, text);
    if (parsed.ok) offer(field.name, text, parsed.value, `the ${field.name} column`);
    else notes.push(`${ref}: the ${field.name} column "${text}" was not read (${parsed.reason})`);
  }
  // the Specs cell of a version 2 render: `resistance 10k · tolerance ±1%`
  for (const item of cellOf(cells, COLUMNS.specs).split('·').map((s) => s.trim()).filter(Boolean)) {
    const [, name = '', text = ''] = /^(\S+)\s+(.+)$/.exec(item) ?? [];
    const field = fields.find((x) => x.name === name);
    const parsed = field && parseField(field, text);
    if (parsed?.ok) offer(name, text, parsed.value, 'the Specs column');
    else notes.push(`${ref}: "${item}" in the Specs column was not read as a ${category} spec`);
  }
  const primary = REGISTRY[category].primary;
  // `600R @ 100MHz` is one rating: its condition must not be read as a rating of its own
  for (const tok of value.replace(/\s*@\s*/g, '@').split(/[\s,]+/).filter(Boolean)) {
    // a bare number ("0805", "100") names no unit: it can only be the part's
    // own rating (a resistor's "100"), never a side field like an ESR
    const bare = /^\d+(?:\.\d+)?$/.test(tok);
    const hits = fields.flatMap((field): { field: FieldSpec; parsed: SpecValue | null }[] => {
      if (field.columnOnly || (bare && field.name !== primary)) return [];
      // a text field of no set shape accepts anything, so only a typed field can claim a token
      if (field.type.kind === 'text' && !field.type.read) return [];
      const parsed = parseField(field, tok);
      if (parsed.ok) return [{ field, parsed: parsed.value }];
      return bareRating(field, tok) ? [{ field, parsed: null }] : [];
    });
    const only = hits.length === 1 ? hits[0]! : null;
    if (only?.parsed) offer(only.field.name, tok, only.parsed, `value "${value}"`);
    else if (only) notes.push(`${ref}: "${tok}" in value "${value}" is ${only.field.name} without its condition; write specs.${only.field.name} like "${only.field.example}"`);
    else if (hits.length > 1) notes.push(`${ref}: "${tok}" in value "${value}" could be ${hits.map((h) => h.field.name).join(' or ')}; left for you to place`);
    else if (RATED.has(category) && fields.length) notes.push(`${ref}: "${tok}" in value "${value}" is not a ${category} spec; ignored`);
  }
  const specs: Record<string, string> = {};
  for (const f of fields) {
    const hit = found.get(f.name);
    if (hit) specs[f.name] = hit.raw;
  }
  return specs;
}

/**
 * A row's category: its Category cell (a version 2 render has one), else what
 * the refdes implies. `D` implies a diode, so an LED footprint or symbol, which
 * is certain, is believed over it.
 */
function categoryOf(ref: string, cells: Record<string, string>, footprint: string, notes: string[]): PartCategory | null {
  const prefix = refPrefix(ref);
  const stated = cellOf(cells, COLUMNS.category).replace(/\s*\(inferred\)$/, '').toLowerCase();
  if (isCategory(stated) && categoryFitsPrefix(stated, prefix)) return stated;
  const implied = prefix === 'D' && (/^LED_/.test(footprint) || /^[^:]+:LED/.test(cellOf(cells, COLUMNS.libId))) ? 'led' : inferCategory(prefix);
  if (stated && implied) notes.push(`${ref}: the Category column "${stated}" is not a category for this refdes; read as ${implied}`);
  return implied;
}

/** A version 2 entry with empty fields left out; `formatManifest` puts the keys in order. */
function entry(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || (v === '' && k !== 'value') || v === false) continue; // an empty Value cell is still the part's value
    if (Array.isArray(v) && !v.length) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) continue;
    out[k] = v;
  }
  return out;
}

/** Name MPNs that were separate order lines only for a space, which the new manifest orders as one. */
function noteSpacing(rows: readonly BomRow[], notes: string[]): void {
  const spellings = new Map<string, Map<string, string>>();
  for (const r of rows) {
    if (!r.hasMpn) continue;
    const key = mpnKey(r.mpn);
    const seen = spellings.get(key) ?? new Map<string, string>();
    if (!seen.has(r.mpn.toUpperCase())) seen.set(r.mpn.toUpperCase(), `${r.refdes} "${r.mpn}"`);
    spellings.set(key, seen);
  }
  for (const seen of spellings.values()) if (seen.size > 1) notes.push(`${[...seen.values()].join(' and ')} differ only in spacing: one part, now one order line`);
}

/** CSVs the old source gives, per supplier and unverified mode, for the self-check. */
function csvs(rows: BomRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const supplier of SUPPLIERS) {
    for (const includeUnverified of [false, true]) {
      out.set(`${supplier}${includeUnverified ? ' --include-unverified' : ''}`, buildExport(rows, supplier, { boards: 1, spares: 10, includeUnverified, identity: PART_IDENTITY }).csv);
    }
  }
  return out;
}

/** The first line two texts differ on, for an actionable self-check failure. */
function firstDifference(a: string, b: string): string {
  const la = a.split('\n');
  const lb = b.split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] !== lb[i]) return `line ${i + 1}: was ${JSON.stringify(la[i] ?? '')}, would be ${JSON.stringify(lb[i] ?? '')}`;
  }
  return 'no line differs';
}

/**
 * Finish an import: parse the candidate as a manifest, and require it to
 * order exactly what `expected` (the old source's rows) orders. Exported so
 * the guard itself is tested; callers use `importBom` / `upgradeManifest`.
 */
export function finish(candidate: Record<string, unknown>, expected: BomRow[], errors: string[], notes: string[]): ImportResult {
  if (errors.length) return { manifest: null, json: null, errors, notes };
  const json = formatManifest(JSON.stringify(candidate));
  const { manifest, findings } = parseManifest(json);
  if (!manifest) return { manifest: null, json: null, errors: findings.map((f) => `the imported manifest does not parse: ${f.detail}`), notes };
  const before = csvs(expected);
  const after = csvs(manifestRows(manifest));
  for (const [k, csv] of before) {
    if (after.get(k) !== csv) {
      errors.push(`the imported manifest would change the ${k} export (${firstDifference(csv, after.get(k)!)}); nothing was written — please report this BOM.md`);
    }
  }
  // the render must read back as the same parts, or BOM.md and the export would disagree
  const reread = csvs(parseBomRecords(renderManifest(manifest)).map((r) => r.row));
  for (const [k, csv] of after) {
    if (reread.get(k) !== csv) errors.push(`the rendered BOM.md would order differently from the manifest for ${k}; nothing was written — please report this BOM.md`);
  }
  return errors.length ? { manifest: null, json: null, errors, notes } : { manifest, json, errors, notes };
}

/** Import a hand-written BOM.md as a version 2 manifest. */
export function importBom(md: string): ImportResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const records = parseBomRecords(md);
  if (!records.length) return { manifest: null, json: null, errors: ['BOM.md has no parts table (a table with a Refdes column)'], notes };
  const seen = new Map<string, string>();
  const parts: Record<string, unknown>[] = [];
  const expected: BomRow[] = [];

  for (const { row, cells } of records) {
    const expanded = expandRefs(row.refdes);
    if ('error' in expanded) {
      errors.push(`row "${row.refdes}": ${expanded.error}`);
      continue;
    }
    const count = expanded.refs.length;
    if (count > 1) {
      notes.push(
        `row "${row.refdes}" was split into ${expanded.refs.join(', ')}, one entry each${row.hasMpn ? `; the old DigiKey and Mouser files counted the row as 1 part per board, the new ones count ${count}` : ''}`,
      );
    }
    if (row.lcsc && !row.noPart && !/^C\d+$/.test(row.lcsc)) {
      errors.push(`row "${row.refdes}": the LCSC cell "${row.lcsc}" is not one LCSC number (C and digits, like C25804); correct it or clear the cell`);
      continue;
    }
    const alternatesText = cellOf(cells, COLUMNS.alternates);
    for (const ref of expanded.refs) {
      const prior = seen.get(ref.toUpperCase());
      if (prior) {
        errors.push(`${ref} appears in two rows ("${prior}" and "${row.refdes}"); a part has one row`);
        continue;
      }
      seen.set(ref.toUpperCase(), row.refdes);
      // "-" in the Manufacturer cell is no manufacturer: the old export printed
      // it on the cart line, a version 2 manifest leaves it out (design D6, D16)
      const manufacturer = isPlaceholder(markdownText(row.manufacturer)) ? '' : row.manufacturer;
      if (row.manufacturer && !manufacturer && !row.noPart) notes.push(`${ref}: manufacturer "${row.manufacturer}" is a placeholder; left out, so a cart line shows it blank`);
      const footprint = isPlaceholder(row.footprint) ? '' : row.footprint;
      if (row.footprint && !footprint && !row.noPart) notes.push(`${ref}: footprint "${row.footprint}" is a placeholder; left out, so the JLCPCB file shows it blank`);
      expected.push({ ...row, refdes: ref, manufacturer, footprint });
      // the old export ordered a part whatever such a column said, so the import may not drop it
      const dnpText = cellOf(cells, COLUMNS.dnp);
      if (dnpText && !row.dnp && !row.noPart) notes.push(`${ref}: the DNP column "${dnpText}" was not read and the part is still ordered; set "dnp": true if it is not fitted`);
      const rangeText = cellOf(cells, COLUMNS.tempRange);
      const range = rangeText ? parseField(TEMP_RANGE, rangeText) : null;
      if (range && !range.ok) notes.push(`${ref}: the temperature column "${rangeText}" was not read (${range.reason})`);

      const category = categoryOf(ref, cells, footprint, notes);
      if (!category && !row.noPart) notes.push(`${ref}: prefix ${refPrefix(ref)} does not imply a category; set "category"`);
      const specs = category ? specsFrom(ref, category, row.value, cells, notes) : {};
      const singleSource = /^\(single source: (.+)\)$/.exec(alternatesText)?.[1] ?? '';
      const suppliers: { supplier: string; partNumber: string }[] = [];
      if (row.lcsc) suppliers.push({ supplier: 'lcsc', partNumber: row.lcsc });
      const dk = cellOf(cells, COLUMNS.digikey);
      if (dk) suppliers.push({ supplier: 'digikey', partNumber: dk });
      const mo = cellOf(cells, COLUMNS.mouser);
      if (mo) suppliers.push({ supplier: 'mouser', partNumber: mo });
      if (alternatesText && !singleSource) notes.push(`${ref}: the alternates text "${alternatesText}" was not read; add each as {"manufacturer", "mpn"}`);

      parts.push(
        entry({
          ref,
          value: row.value,
          category: category ?? undefined,
          group: cellOf(cells, COLUMNS.group),
          manufacturer: row.noPart ? '' : manufacturer,
          mpn: row.hasMpn ? row.mpn : '',
          libId: cellOf(cells, COLUMNS.libId),
          footprint,
          suppliers,
          singleSource,
          specs,
          tempRange: range?.ok ? rangeText : '',
          dnp: row.dnp,
          rationale: cellOf(cells, COLUMNS.rationale),
          // the old export ordered every row without the UNVERIFIED flag: keep that reading
          verified: !row.unverified && !row.noPart,
          offBoard: row.offBoard,
          noPart: row.noPart,
        }),
      );
    }
  }
  noteSpacing(expected, notes);
  return finish({ version: MANIFEST_VERSION, parts }, expected, errors, notes);
}

/**
 * Upgrade a version 1 manifest to version 2: every field kept, the category
 * inferred where the prefix is certain, specs read from the value as an
 * import reads them, and `verified` set to what the old export did with the
 * row (it also honoured an UNVERIFIED note in the rationale).
 */
export function upgradeManifest(v1: PartsManifest): ImportResult {
  const errors: string[] = [];
  const notes: string[] = [];
  // a "-" footprint is left blank, as an import leaves it
  const blank = new Set(v1.parts.filter((e) => e.footprint !== undefined && isPlaceholder(e.footprint)).map((e) => e.ref));
  for (const ref of blank) notes.push(`${ref}: its footprint is a placeholder; left out, so the JLCPCB file shows it blank`);
  const expected = manifestRows(v1).map((r) => (blank.has(r.refdes) ? { ...r, footprint: '' } : r));
  const flagged = new Map(expected.map((r) => [r.refdes, r.unverified]));
  const parts = v1.parts.map((e) => {
    const category = categoryOf(e.ref, { symbol: e.libId ?? '' }, e.footprint ?? '', notes);
    if (!category && !e.noPart) notes.push(`${e.ref}: prefix ${refPrefix(e.ref)} does not imply a category; set "category"`);
    const specs = category ? specsFrom(e.ref, category, e.value, {}, notes) : {};
    const hasOrderable = !isPlaceholderCell(e.mpn);
    return entry({
      ...e,
      mpn: isPlaceholderCell(e.mpn) ? '' : orderableMpn(e.mpn!),
      footprint: blank.has(e.ref) ? '' : e.footprint,
      category: category ?? undefined,
      specs,
      verified: hasOrderable ? !flagged.get(e.ref) : e.verified === true,
    });
  });
  noteSpacing(expected, notes);
  return finish({ version: MANIFEST_VERSION, parts, ...(v1.substitutions?.length ? { substitutions: v1.substitutions } : {}) }, expected, errors, notes);
}

/** The keys a version 1 manifest's entries carry that version 1 never read, so an upgrade does not keep them: named, since a hand may have added them. */
export function unreadV1Keys(json: string): string[] {
  const { parts } = JSON.parse(json) as { parts: Record<string, unknown>[] };
  return parts.flatMap((p) => {
    const extra = Object.keys(p).filter((k) => !V1_KEYS.includes(k));
    return extra.length ? [`${String(p.ref)}: ${extra.map((k) => `"${k}"`).join(', ')} ${extra.length === 1 ? 'was' : 'were'} never read in version 1 and not kept; add to the new manifest what still holds`] : [];
  });
}

/** Every category with required specs, for help text. */
export const CATEGORIES_WITH_SPECS = Object.entries(REGISTRY)
  .filter(([, c]) => c.required.length)
  .map(([k]) => k);
