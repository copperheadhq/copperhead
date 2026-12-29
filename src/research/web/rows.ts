/**
 * Finding the row of a page that states a field of this part
 * (add-part-verification D21 step 6). Pure and offline, like prove.ts.
 *
 * The finder only names pages. The checker reads the rows itself: a line that
 * is one of the field's labels followed by a line that is its value (the two
 * cells of a specification table), or one line holding both (`Tolerance: ±10%`).
 * The row's own text becomes the quote, and prove.ts then holds that quote to
 * every rule it holds any quote to. Nothing is taken from prose, so a page
 * without such a row proves nothing for the field.
 *
 * Whose row it is matters as much as what it says, because product pages carry
 * other parts' values too. A row counts only while the page is talking about
 * this part: from a mention of its MPN until a heading of other products, a
 * line naming another part, or OWN_REACH characters of other text. Under a
 * heading of other products only the part's own name as a title starts its
 * rows again; a sentence such as "replaces X" does not.
 */
import { fieldOf, type FieldSpec } from '../../kicad/parts/categories.js';
import { normalizeQuoteText } from './extract.js';
import { labelsFor, notOnWebReason, PACKAGE_LABELS } from './labels.js';
import { findManufacturer, findMpn, MAX_QUOTE_LENGTH, proveCandidate, readValue, type Proof, type WebPage, type WebTarget } from './prove.js';

/** How far after a mention of the part its rows may be. */
const OWN_REACH = 3000;
/** The longest value cell; anything longer is prose. */
const MAX_VALUE = 100;
/** The longest value cell of a field read as words (`Thick Film Resistor`). */
const MAX_WORDS = 40;

/** Headings after which a page lists other parts. */
const OTHER_PARTS =
  /^(?:(?:show|view|see|browse|all|our)\s+)?(?:similar|related|alternative|alternate|substitute|equivalent|comparable|recommended|suggested|featured|other)\s+(?:products?|parts?|items?|components?|devices?|results?)\b|^(?:alternatives?|substitutes?|cross[- ]references?|recommendations?)\b|^customers\s+(?:also|who)\b|^frequently\s+bought\b|^(?:you\s+may|you\s+might|people)\s+also\b|^recently\s+viewed\b|^more\s+from\b/i;

/** The heading of the page's own specification table. */
const OWN_SPECS = /^(?:products?\s+)?(?:technical\s+)?(?:specifications?|specs|attributes|parameters)(?:\s+(?:table|of\s+.*))?$/i;

/** Labels whose value is a manufacturer part number; a row naming another one starts another part. */
const MPN_LABELS = new Set(['mpn', 'mfr part number', 'mfr. part number', 'mfr part #', 'mfr. part #', 'mfr.part #', 'mfr part no', 'mfr. part no.', 'mfg part number', 'mfg part #', 'manufacturer part number', 'manufacturer part #', 'manufacturer part no', 'manufacturer part no.', 'manufacturer product number']);

const lower = (s: string): string => s.toLowerCase();
const noColon = (s: string): string => s.replace(/\s*:$/, '');

/** A test condition after a label: `RDS(ON) (at VGS=4.5V)`, `Forward Voltage @ If`. Any other qualifier may change the meaning (`(AC)`), so it is not a label. */
const CONDITION_TAIL = /\s*(?:\((?:at|@)[^()]*\)|\([^()]*=[^()]*\)|@\s.{1,40})$/i;

export interface OwnedLine {
  text: string;
  /** Whether the page is talking about this part here. */
  own: boolean;
}

/** Another part's number on a line of its own: one token that starts like this part's MPN, or that is long and shaped like one. */
function namesOther(line: string, mpn: string): boolean {
  if (/\s/.test(line) || line.length < 6 || !/\d/.test(line) || !/[A-Za-z]/.test(line)) return false;
  if (line.slice(0, 4).toUpperCase() === mpn.slice(0, 4).toUpperCase()) return true;
  return /^[A-Z0-9][A-Z0-9/.+#-]{8,}$/.test(line) && line.replace(/[^A-Z]/g, '').length >= 3 && line.replace(/\D/g, '').length >= 3;
}

/** A line that is this part's name and nothing else, its maker's name aside: a title, not a sentence about it. */
function titles(line: string, target: Pick<WebTarget, 'mpn' | 'manufacturer'>): boolean {
  const m = findMpn(line, target.mpn);
  if (!m) return false;
  let rest = line.slice(0, m.at) + line.slice(m.at + m.raw.length);
  const maker = target.manufacturer ? findManufacturer(rest, target.manufacturer) : null;
  if (maker) rest = rest.slice(0, maker.at) + rest.slice(maker.at + maker.raw.length);
  return !/[\p{L}\p{N}]/u.test(rest);
}

/** The page's lines, normalized as quotes are, each marked with whether it is about this part. */
export function ownedLines(text: string, target: Pick<WebTarget, 'mpn' | 'manufacturer'>): OwnedLine[] {
  const lines = text.split('\n').map(normalizeQuoteText).filter(Boolean);
  // a link or tab named "Alternative parts" just above the part's own table starts nothing
  const startsOthers = (i: number): boolean => lines[i]!.length <= 60 && OTHER_PARTS.test(lines[i]!) && !lines.slice(i + 1, i + 4).some((l) => OWN_SPECS.test(l));
  let own = false;
  let underOthers = false;
  let since = 0;
  return lines.map((line, i) => {
    since += line.length + 1;
    if (startsOthers(i)) {
      own = false;
      underOthers = true;
    } else if (underOthers ? titles(line, target) : findMpn(line, target.mpn)) {
      own = true;
      underOthers = false;
      since = 0;
    } else if (since > OWN_REACH || namesOther(line, target.mpn) || (i > 0 && MPN_LABELS.has(lower(noColon(lines[i - 1]!))))) {
      own = false;
    }
    return { text: line, own };
  });
}

/** Whether a cell can be the field's value: a number for a measured field, a few words for a named one. */
function valueCell(field: FieldSpec | 'package', cell: string): boolean {
  if (!cell || cell.length > MAX_VALUE) return false;
  if (field === 'package') return /^(?:(?:smd|chip)[\s-]?)?\d{4,5}(?!\d)/i.test(cell);
  const kind = field.type.kind;
  if (kind === 'enum' || kind === 'text') return cell.length <= MAX_WORDS;
  return /^[±+\-−–<>≤≥~]?\s?[.\d]/.test(cell);
}

/** The quotes of the rows about this part that carry one of `labels` and a value cell, in page order. */
export function rowQuotes(lines: readonly OwnedLine[], labels: readonly string[], field: FieldSpec | 'package'): string[] {
  const known = labels.map((l) => lower(normalizeQuoteText(l))).sort((a, b) => b.length - a.length);
  const exact = new Set(known);
  const isLabel = (line: string): boolean => {
    const l = lower(noColon(line));
    return exact.has(l) || exact.has(lower(noColon(line).replace(CONDITION_TAIL, '')));
  };
  const out: string[] = [];
  for (const [i, { text, own }] of lines.entries()) {
    if (!own) continue;
    let quote: string | null = null;
    if (isLabel(text)) {
      const next = lines[i + 1];
      if (!next?.own || !valueCell(field, next.text)) continue;
      // a second value beside the first is a row of a table of several parts
      const beside = lines[i + 2]?.text;
      if (beside !== undefined && field !== 'package' && valueCell(field, beside)) {
        const a = readValue(field, next.text);
        const b = readValue(field, beside);
        if (a.ok && b.ok && a.raw !== b.raw) continue;
      }
      quote = `${text} ${next.text}`;
    } else {
      const label = known.find((l) => lower(text).startsWith(l) && !/[a-z0-9]/i.test(text[l.length] ?? ''));
      if (label === undefined) continue;
      const rest = text.slice(label.length).replace(/^\s*[:|=]?\s*/, '');
      if (valueCell(field, rest)) quote = text;
    }
    if (quote !== null && quote.length <= MAX_QUOTE_LENGTH && !out.includes(quote)) out.push(quote);
  }
  return out;
}

/**
 * What the page proves about one spec field, or the package, of this part.
 * Rows are tried in page order; the first that decides (a match, a mismatch,
 * or a page that gives two values) is the answer. A row under other test
 * conditions does not decide, so a later row under the manifest's may.
 */
export function proveField(target: WebTarget, name: string, page: WebPage, lines: readonly OwnedLine[]): Proof {
  const none = (reason: 'not-this-part' | 'not-checkable' | 'not-stated', detail: string): Proof => ({ field: name, result: 'unknown', reason, detail });
  if (name !== 'package' && !labelsFor(target.category, name)) return none('not-checkable', notOnWebReason(target.category, name) ?? `${target.category} has no field ${name}`);
  if (name === 'package' && !target.footprintCase?.imperial) return none('not-checkable', 'package is compared only for a chip passive whose footprint gives its case (D6)');
  if (!findMpn(normalizeQuoteText(page.text), target.mpn)) return none('not-this-part', `the page does not name ${target.mpn}`);
  const spec = name === 'package' ? null : fieldOf(target.category, name)!;
  const labels = name === 'package' ? PACKAGE_LABELS : labelsFor(target.category, name)!;
  let undecided: Proof | null = null;
  for (const quote of rowQuotes(lines, labels, spec ?? 'package')) {
    const p = proveCandidate(target, { field: name, url: page.url, quote }, page);
    if (p.result !== 'unknown' || p.reason === 'ambiguous') return p;
    if (!undecided || (!undecided.fact && p.fact)) undecided = p;
  }
  return undecided ?? none('not-stated', `the page has no row that states the ${spec?.label ?? 'package'} of ${target.mpn}`);
}
