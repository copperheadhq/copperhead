/**
 * What a fetched page proves about a part (add-part-verification D21 steps
 * 5 to 9). Pure and offline: it reads extracted page text, never the network,
 * so `parts verify --offline` replays it from stored bytes and `check` can
 * import it. The network half (URL policy, robots.txt, fetch, store) is
 * checker.ts.
 *
 * The finder only says where to look. Everything here is decided by code:
 *
 *   5. the page names this part's MPN (by MPN key) or nothing on it counts;
 *      the maker is a match when the page names it, never a mismatch;
 *   6. the quote (a row found by rows.ts), normalized, is on the page;
 *   7. the quote carries a label of the field and exactly one value of the
 *      field's kind (with its test conditions, for a conditioned field);
 *   8. the page gives one value for the field: a family datasheet or a table
 *      of several parts yields `ambiguous`, never the wrong row;
 *   9. the value goes through the registry comparator, manifest first.
 *
 * Whatever fails first decides the reason. A web identity verdict is never a
 * mismatch, and the web never gives a lifecycle fact.
 */
import { compareSpec, type Verdict } from '../../kicad/parts/compare.js';
import { fieldOf, parseField, sameSpec, type FieldKind, type FieldSpec, type PartCategory, type PlainKind, type SpecValue } from '../../kicad/parts/categories.js';
import { manufacturerNames, mpnKey } from '../../kicad/parts/manufacturers.js';
import { normalizeQuoteText, type ExtractorId } from './extract.js';
import { labelsFor, notOnWebReason, PACKAGE_LABELS, UNIT_SPELLINGS } from './labels.js';

/** Longest row text taken as a quote (D21). */
export const MAX_QUOTE_LENGTH = 300;

/** Characters after a label in which the page-wide scan reads that label's value (D21 step 8). */
const WINDOW = 80;

/** What is being checked: one component or alternate, as the manifest resolves it. */
export interface WebTarget {
  component: string;
  alternate?: string;
  category: PartCategory;
  /** The discriminator's value (`mlcc`, `n-mosfet`), when the category has one. */
  discriminator?: string;
  mpn: string;
  manufacturer?: string;
  /** Resolved specs, a rating read from `value` included (add-structured-part-specs D21). */
  specs: Readonly<Record<string, SpecValue>>;
  /** The case the footprint gives (add-structured-part-specs D18); package is comparable only for a chip. */
  footprintCase: { imperial?: string; metric: string } | null;
  /** The LCSC number, when the part has one: the web cannot do the #535 check for it. */
  lcsc?: string;
}

/** One finder proposal: where a field is stated, and the sentence that states it. */
export interface WebCandidate {
  field: string;
  url: string;
  quote: string;
}

/** A page's extracted text and where it came from. */
export interface WebPage {
  /** The URL the finder proposed: the proof link. */
  url: string;
  text: string;
  extractor: ExtractorId;
  /** SHA-256 of the stored bytes. */
  evidence: string;
}

/** The `text-quote` locator of D23. */
export interface TextQuoteLocator {
  kind: 'text-quote';
  url: string;
  extractor: ExtractorId;
  /** Normalized verbatim text. */
  quote: string;
  /** Where the quote starts in the normalized page text. */
  offset: number;
}

/** A committed web fact (D23). */
export interface WebFact {
  source: 'web';
  field: string;
  /** The value lexeme as the page wrote it (assembled with its conditions for a conditioned field). */
  raw: string;
  /** Base-unit number, or canonical text. */
  value: number | string;
  locator: TextQuoteLocator;
  evidence: string;
}

export type WebReason =
  | 'not-this-part'
  | 'quote-not-found'
  | 'unlabelled'
  | 'unreadable'
  | 'ambiguous'
  | 'not-checkable'
  | 'not-stated'
  | 'conditions-differ';

/** What one candidate (or a page, for identity) proves. A fact is present whenever the quote was proven, whatever the result. */
export interface Proof {
  field: string;
  result: Verdict;
  /** Why it is not a match: a reason code on `unknown`, a clause on `mismatch`. */
  reason?: WebReason | string;
  detail?: string;
  fact?: WebFact;
}

const unknown = (field: string, reason: WebReason, detail: string, fact?: WebFact): Proof => ({ field, result: 'unknown', reason, detail, ...(fact ? { fact } : {}) });

// ---- text helpers ----

/** ASCII-only lowering: keeps every offset, unlike toLowerCase on some scripts. */
const lowerAscii = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const upperAscii = (s: string): string => s.replace(/[a-z]/g, (c) => c.toUpperCase());
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every place a label occurs as whole words, case ignored: [start, end) in `text`. */
function labelHits(text: string, labels: readonly string[]): { start: number; end: number; label: string }[] {
  const lowered = lowerAscii(text);
  const hits: { start: number; end: number; label: string }[] = [];
  for (const label of labels) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRe(lowerAscii(normalizeQuoteText(label)))}(?![a-z0-9])`, 'g');
    for (const m of lowered.matchAll(re)) hits.push({ start: m.index!, end: m.index! + m[0].length, label });
  }
  // a longer label covering a shorter one at the same place is one hit
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  return hits.filter((h, i) => !hits.slice(0, i).some((o) => o.start <= h.start && o.end >= h.end));
}

// ---- reading values ----

interface Lexeme {
  raw: string;
  /** Normalized for the manifest's parser. */
  text: string;
  at: number;
}

/** A number with its sign and unit as a page writes it: `25 V`, `±10%`, `32 mΩ`, `600W`, `1/10W`. */
const NUMBER_RE = /(?<![\w.\/])([±+\-−–]\s?)?(\d+\/\d+|\d+(?:\.\d+)?)(?:\s?([A-Za-zµμΩ°%²]+(?:\/°C²)?(?:\s?DC)?))?(?![\w.\/])/g;

function spelled(unit: string): string {
  for (const [from, to] of UNIT_SPELLINGS) if (unit === from) return to;
  return unit;
}

function numberLexemes(text: string): Lexeme[] {
  const out: Lexeme[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const sign = (m[1] ?? '').replace(/\s/g, '');
    const unit = m[3] ? spelled(m[3].replace(/\s+/g, '')) : '';
    out.push({ raw: m[0].trim(), text: `${sign}${m[2]}${unit}`, at: m.index! });
  }
  return out;
}

/** Words and runs of two or three words, longest first, each tried once (`Semi-Shielded`, `thick film`). */
function phraseLexemes(text: string): Lexeme[] {
  const words = [...text.matchAll(/[A-Za-z0-9][A-Za-z0-9+-]*/g)].map((m) => ({ w: m[0], at: m.index! }));
  const out: Lexeme[] = [];
  for (let i = 0; i < words.length; i++) {
    for (let n = 3; n >= 1; n--) {
      if (i + n > words.length) continue;
      const group = words.slice(i, i + n);
      const raw = text.slice(group[0]!.at, group[n - 1]!.at + group[n - 1]!.w.length);
      out.push({ raw, text: raw, at: group[0]!.at });
    }
  }
  return out;
}

/** A plain kind as a field the manifest's parser reads. */
const asField = (type: PlainKind, name = 'value'): FieldSpec => ({ name, label: name, type, rule: 'eq', example: '' });

/** Whether a lexeme states its kind's unit: a web value needs its unit, except a plain count, a plain number or a word. */
function unitWritten(type: PlainKind, lex: Lexeme): boolean {
  if (type.kind === 'quantity') return type.unit === 'number' ? /^[+-]?[\d.]+$/.test(lex.text) : /[^\d.+±-]/.test(lex.text);
  if (type.kind === 'percent') return /%/.test(lex.text) || (!!type.of && /[^\d.+±%-]/.test(lex.text));
  if (type.kind === 'ppm') return /ppm/i.test(lex.text);
  return true;
}

/** Every distinct reading of a plain kind in `text`, in order of appearance. */
function readingsOf(type: PlainKind, text: string): { value: SpecValue; lex: Lexeme }[] {
  const lexemes = type.kind === 'enum' || type.kind === 'text' ? phraseLexemes(text) : numberLexemes(text);
  const out: { value: SpecValue; lex: Lexeme }[] = [];
  const covered: [number, number][] = [];
  for (const lex of lexemes) {
    if (type.kind === 'enum' && covered.some(([s, e]) => lex.at >= s && lex.at < e)) continue;
    if (type.kind === 'int' && !/^\d+$/.test(lex.text)) continue;
    if (!unitWritten(type, lex)) continue;
    const r = parseField(asField(type), lex.text);
    if (!r.ok) continue;
    if (type.kind === 'text' && !type.read) continue; // free text is never read off a page
    out.push({ value: r.value, lex });
    if (type.kind === 'enum') covered.push([lex.at, lex.at + lex.raw.length]);
  }
  return out;
}

const distinct = (vs: SpecValue[]): SpecValue[] => vs.filter((v, i) => vs.findIndex((o) => sameSpec(o, v)) === i);

type Reading = { ok: true; value: SpecValue; raw: string } | { ok: false; reason: 'unreadable' | 'ambiguous' | 'not-stated'; detail: string };

/**
 * The one value of `field` a quote states, or why not. A conditioned field
 * needs exactly one rating and exactly one of each test condition; a token
 * that reads both as the rating and as a condition makes it ambiguous.
 */
export function readValue(field: FieldSpec, quote: string): Reading {
  const t: FieldKind = field.type;
  if (t.kind === 'range') return { ok: false, reason: 'unreadable', detail: 'a range is not read from a page' };
  if (t.kind !== 'conditioned') {
    const found = distinct(readingsOf(t, quote).map((r) => r.value));
    if (!found.length) return { ok: false, reason: 'unreadable', detail: `the quote states no ${field.label} with its unit` };
    if (found.length > 1) return { ok: false, reason: 'ambiguous', detail: `the quote states ${found.length} values: ${found.map((v) => v.raw).join(', ')}` };
    const raw = readingsOf(t, quote).find((r) => sameSpec(r.value, found[0]!))!.lex.raw;
    return { ok: true, value: found[0]!, raw };
  }
  const ratings = readingsOf(t.of, quote);
  const conds = t.conditions.map((c) => readingsOf(c.type, quote));
  // a token that is both the rating and a condition decides nothing
  const clash = ratings.find((r) => conds.some((cs) => cs.some((c) => c.lex.at === r.lex.at)));
  if (clash) return { ok: false, reason: 'ambiguous', detail: `"${clash.lex.raw}" reads as both the ${field.label} and its condition` };
  const rating = distinct(ratings.map((r) => r.value));
  if (!rating.length) return { ok: false, reason: 'unreadable', detail: `the quote states no ${field.label} with its unit` };
  if (rating.length > 1) return { ok: false, reason: 'ambiguous', detail: `the quote states ${rating.length} values: ${rating.map((v) => v.raw).join(', ')}` };
  const parts: string[] = [];
  for (let i = 0; i < t.conditions.length; i++) {
    const vs = distinct(conds[i]!.map((c) => c.value));
    if (!vs.length) return { ok: false, reason: 'not-stated', detail: `the quote does not state the ${t.conditions[i]!.label}` };
    if (vs.length > 1) return { ok: false, reason: 'ambiguous', detail: `the quote states ${vs.length} values of the ${t.conditions[i]!.label}` };
    parts.push(vs[0]!.text);
  }
  const ratingLex = ratings.find((r) => sameSpec(r.value, rating[0]!))!.lex;
  const assembled = `${ratingLex.text} @ ${parts.join(', ')}`;
  const r = parseField(field, assembled);
  if (!r.ok) return { ok: false, reason: 'unreadable', detail: r.reason };
  return { ok: true, value: r.value, raw: `${ratingLex.raw} @ ${parts.join(', ')}` };
}

/** The first value of the field after one label occurrence, for the page-wide scan. Conditions only when the window states them. */
function windowValue(field: FieldSpec, window: string): { value: SpecValue; conditioned: boolean } | null {
  const t = field.type;
  if (t.kind === 'range') return null;
  if (t.kind !== 'conditioned') {
    const first = readingsOf(t, window)[0];
    return first ? { value: first.value, conditioned: false } : null;
  }
  const rating = readingsOf(t.of, window)[0];
  if (!rating) return null;
  const conds = t.conditions.map((c) => readingsOf(c.type, window)[0]);
  if (conds.every(Boolean)) {
    const r = parseField(field, `${rating.lex.text} @ ${conds.map((c) => c!.value.text).join(', ')}`);
    if (r.ok) return { value: r.value, conditioned: true };
  }
  return { value: rating.value, conditioned: false };
}

/**
 * D21 step 8: every value the page gives the field under its labels. Another
 * value under the same conditions (or with none stated) is a second answer,
 * and the page proves nothing for the field.
 */
function pageConflict(field: FieldSpec, labels: readonly string[], text: string, mine: SpecValue): SpecValue | null {
  const conditioned = field.type.kind === 'conditioned';
  for (const hit of labelHits(text, labels)) {
    const got = windowValue(field, text.slice(hit.end, hit.end + WINDOW));
    if (!got) continue;
    if (!conditioned) {
      if (!sameSpec(got.value, mine)) return got.value;
      continue;
    }
    const sameRating = got.value.value !== undefined && mine.value !== undefined && sameSpec({ ...got.value, conditions: [] }, { ...mine, conditions: [] });
    if (sameRating) continue;
    // another rating under the same conditions, or with none stated, is a second answer
    if (!got.conditioned || sameSpec({ ...got.value, value: 0, raw: '', text: '' }, { ...mine, value: 0, raw: '', text: '' })) return got.value;
  }
  return null;
}

// ---- identity ----

/** Where the manifest MPN occurs on the page by MPN key, or -1. A letter or digit straight after it is another part. */
export function findMpn(text: string, mpn: string): { at: number; raw: string } | null {
  const key = mpnKey(mpn);
  if (!key) return null;
  const upper = upperAscii(text);
  let from = 0;
  for (;;) {
    const at = upper.indexOf(key, from);
    if (at < 0) return null;
    const before = upper[at - 1] ?? ' ';
    const after = upper[at + key.length] ?? ' ';
    if (!/[A-Z0-9]/.test(before) && !/[A-Z0-9]/.test(after)) return { at, raw: text.slice(at, at + key.length) };
    from = at + 1;
  }
}

/** Where a name of the part's maker occurs on the page. Names under 4 letters (`TI`, `ST`) are too common to count. */
export function findManufacturer(text: string, manufacturer: string): { at: number; raw: string } | null {
  const names = manufacturerNames(manufacturer).filter((n) => n.replace(/[^\p{L}]/gu, '').length >= 4);
  let best: { at: number; raw: string } | null = null;
  for (const hit of labelHits(text, names)) if (!best || hit.start < best.at) best = { at: hit.start, raw: text.slice(hit.start, hit.end) };
  return best;
}

const locator = (page: WebPage, quote: string, offset: number): TextQuoteLocator => ({ kind: 'text-quote', url: page.url, extractor: page.extractor, quote, offset });

/**
 * D21 step 5 for one page: the MPN (match, or `not-this-part`) and the maker
 * (match, or `not-stated`). Never a mismatch: a page naming another MPN or
 * maker (a cross-reference box) proves nothing about this part.
 */
export function proveIdentity(target: WebTarget, page: WebPage): { mpn: Proof; manufacturer: Proof } {
  const text = normalizeQuoteText(page.text);
  const m = findMpn(text, target.mpn);
  const mpn: Proof = m
    ? { field: 'mpn', result: 'match', fact: { source: 'web', field: 'mpn', raw: m.raw, value: mpnKey(target.mpn), locator: locator(page, m.raw, m.at), evidence: page.evidence } }
    : unknown('mpn', 'not-this-part', `the page does not name ${target.mpn}`);
  if (!m) return { mpn, manufacturer: unknown('manufacturer', 'not-this-part', `the page does not name ${target.mpn}`) };
  if (!target.manufacturer) return { mpn, manufacturer: unknown('manufacturer', 'not-stated', 'the manifest names no manufacturer') };
  const f = findManufacturer(text, target.manufacturer);
  const manufacturer: Proof = f
    ? { field: 'manufacturer', result: 'match', fact: { source: 'web', field: 'manufacturer', raw: f.raw, value: target.manufacturer, locator: locator(page, f.raw, f.at), evidence: page.evidence } }
    : unknown('manufacturer', 'not-stated', `the page does not name ${target.manufacturer}`);
  return { mpn, manufacturer };
}

// ---- package (chip passives only, D6) ----

const IMPERIAL = new Set(['01005', '0201', '0402', '0603', '0805', '1206', '1210', '1806', '1812', '2010', '2220', '2512']);
const METRIC = new Set(['0402', '0603', '1005', '1608', '2012', '3216', '3225', '4516', '4532', '5025', '5750', '6332']);

/** EIA chip cases a text names: `0603 (1608 Metric)` and bare `0603` are imperial, `1608 Metric` is metric. */
function chipCases(text: string): { system: 'imperial' | 'metric'; code: string; raw: string; at: number }[] {
  const out: { system: 'imperial' | 'metric'; code: string; raw: string; at: number }[] = [];
  const taken: [number, number][] = [];
  for (const m of text.matchAll(/(?<![\d.])(\d{4,5})\s*\(\s*(\d{4,5})\s*metric\s*\)/gi)) {
    if (IMPERIAL.has(m[1]!)) out.push({ system: 'imperial', code: m[1]!, raw: m[0], at: m.index! });
    taken.push([m.index!, m.index! + m[0].length]);
  }
  for (const m of text.matchAll(/(?<![\d.])(\d{4,5})\s*metric/gi)) {
    if (taken.some(([s, e]) => m.index! >= s && m.index! < e)) continue;
    if (METRIC.has(m[1]!)) out.push({ system: 'metric', code: m[1]!, raw: m[0], at: m.index! });
    taken.push([m.index!, m.index! + m[0].length]);
  }
  for (const m of text.matchAll(/(?<![\d.])(\d{4,5})(?![\d.])/g)) {
    if (taken.some(([s, e]) => m.index! >= s && m.index! < e)) continue;
    if (IMPERIAL.has(m[1]!)) out.push({ system: 'imperial', code: m[1]!, raw: m[0], at: m.index! });
  }
  return out.sort((a, b) => a.at - b.at);
}

const caseKey = (c: { system: string; code: string }): string => `${c.system}:${c.code}`;

function provePackage(target: WebTarget, cand: WebCandidate, page: WebPage, quote: string, offset: number): Proof {
  const fp = target.footprintCase;
  if (!fp?.imperial) return unknown('package', 'not-checkable', 'package is compared only for a chip passive whose footprint gives its case (D6)');
  if (!labelHits(quote, PACKAGE_LABELS).length) return unknown('package', 'unlabelled', 'the quote does not name the package or case');
  const found = chipCases(quote);
  const keys = [...new Set(found.map(caseKey))];
  if (!keys.length) return unknown('package', 'unreadable', 'the quote names no EIA chip case');
  if (keys.length > 1) return unknown('package', 'ambiguous', `the quote names ${keys.length} cases`);
  const mine = found[0]!;
  const text = normalizeQuoteText(page.text);
  for (const hit of labelHits(text, PACKAGE_LABELS)) {
    const other = chipCases(text.slice(hit.end, hit.end + WINDOW))[0];
    if (other && caseKey(other) !== caseKey(mine)) return unknown('package', 'ambiguous', `the page also gives the case ${other.raw}`);
  }
  const fact: WebFact = { source: 'web', field: 'package', raw: mine.raw, value: caseKey(mine), locator: locator(page, quote, offset), evidence: page.evidence };
  const expected = mine.system === 'imperial' ? fp.imperial : fp.metric;
  if (mine.code === expected) return { field: 'package', result: 'match', fact };
  return { field: 'package', result: 'mismatch', reason: `the page gives ${mine.raw}, the footprint ${mine.system === 'imperial' ? fp.imperial : `${fp.metric} metric`}`, fact };
}

// ---- one candidate ----

/**
 * What one candidate proves about one spec field (or the package) of the
 * target, from the page's extracted text. Identity fields are proven per page
 * by proveIdentity; a candidate naming one is answered by it.
 */
export function proveCandidate(target: WebTarget, cand: WebCandidate, page: WebPage): Proof {
  const field = cand.field;
  if (field === 'lifecycle') return unknown(field, 'not-checkable', 'the web never gives a lifecycle fact: a word on a page has no date and no authority');
  if (field === 'mpn' || field === 'manufacturer') return proveIdentity(target, page)[field];

  const text = normalizeQuoteText(page.text);
  if (!findMpn(text, target.mpn)) return unknown(field, 'not-this-part', `the page does not name ${target.mpn}`);

  const quote = normalizeQuoteText(cand.quote);
  if (!quote) return unknown(field, 'quote-not-found', 'the quote is empty');
  if (quote.length > MAX_QUOTE_LENGTH) return unknown(field, 'quote-not-found', `the quote is longer than ${MAX_QUOTE_LENGTH} characters`);
  const offset = text.indexOf(quote);
  if (offset < 0) return unknown(field, 'quote-not-found', 'the quote is not on the page');

  if (field === 'package') return provePackage(target, cand, page, quote, offset);

  const spec = fieldOf(target.category, field);
  const labels = labelsFor(target.category, field);
  if (!spec || !labels) return unknown(field, 'not-checkable', notOnWebReason(target.category, field) ?? `${target.category} has no field ${field}`);
  if (!labelHits(quote, labels).length) return unknown(field, 'unlabelled', `the quote does not name the ${spec.label}`);

  const read = readValue(spec, quote);
  if (!read.ok) return unknown(field, read.reason, read.detail);

  const other = pageConflict(spec, labels, text, read.value);
  if (other) return unknown(field, 'ambiguous', `the page also gives the ${spec.label} as ${other.raw}`);

  const fact: WebFact = {
    source: 'web',
    field,
    raw: read.raw,
    value: read.value.value ?? read.value.text,
    locator: locator(page, quote, offset),
    evidence: page.evidence,
  };
  const mine = target.specs[field];
  if (!mine) return unknown(field, 'not-stated', `the manifest does not state the ${spec.label}`, fact);
  const cmp = compareSpec(spec, mine, read.value);
  if (cmp.result === 'unknown') return unknown(field, 'conditions-differ', cmp.reason ?? 'under different conditions', fact);
  return { field, result: cmp.result, ...(cmp.reason ? { reason: cmp.reason } : {}), fact };
}

// ---- a committed fact, judged again (D11) ----

/**
 * What a committed web fact says against the part as the manifest states it
 * now, from the fact alone: no page, no store, no network. `check` uses it to
 * recompute committed web verdicts (add-part-verification D11, D22) and catch
 * a hand edit; the page-wide steps (identity on the page, one value on the
 * page) were proven when the fact was made and are replayed by `--offline`.
 *
 * Identity is never a mismatch here either (D21 step 5): a raw that no longer
 * names the part is `unknown`.
 */
export function judgeWebFact(target: WebTarget, fact: { field: string; raw: string }): Verdict {
  const raw = normalizeQuoteText(fact.raw);
  if (fact.field === 'mpn') return findMpn(raw, target.mpn) ? 'match' : 'unknown';
  if (fact.field === 'manufacturer') return target.manufacturer && findManufacturer(raw, target.manufacturer) ? 'match' : 'unknown';
  if (fact.field === 'lifecycle') return 'unknown';
  if (fact.field === 'package') {
    const fp = target.footprintCase;
    if (!fp?.imperial) return 'unknown';
    const found = chipCases(raw);
    if (new Set(found.map(caseKey)).size !== 1) return 'unknown';
    const c = found[0]!;
    return c.code === (c.system === 'imperial' ? fp.imperial : fp.metric) ? 'match' : 'mismatch';
  }
  const spec = fieldOf(target.category, fact.field);
  const mine = target.specs[fact.field];
  if (!spec || !mine) return 'unknown';
  const read = readValue(spec, raw);
  if (!read.ok) return 'unknown';
  return compareSpec(spec, mine, read.value).result;
}
