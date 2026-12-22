/**
 * The one reader for electrical values in the parts manifest (change
 * add-structured-part-specs, design D3): `10uF`, `4K7`, `100 nF`, `3V3`,
 * `±1%`, `20 ppm`. Pure and synchronous. It returns the value in base units
 * or says why it cannot, and it never guesses:
 *
 * - each unit accepts only the SI prefixes a real part uses, so a slip of
 *   case cannot turn milli into mega: `10MA` (megaamps) and `16mhz`
 *   (millihertz) are refused, while `10MHz` and `10mA` read as written;
 * - `M` on a capacitance is refused outright: SI reads it as mega, legacy
 *   drawings as micro (`10MF`, `10MFD`), and the two differ by 10^12;
 * - a bare number is read only where convention fixes the unit (a
 *   resistance, in ohms); `25` for a voltage asks for `25V` instead.
 */

import { foldEncodings } from '../../memory/bom-table.js';

/** Units written with an SI prefix from a per-unit list (`10uF`, `4K7`). */
type PrefixedUnit = 'Ω' | 'F' | 'H' | 'V' | 'A' | 'W' | 'Hz';
/**
 * Units read from a closed list of spellings, each with its scale. `Vac` is
 * apart from `V` on purpose: an AC rating and a DC rating are different
 * measurements, and `275Vac` must not read as 275 V DC. `number` is a plain
 * ratio (a Q factor, an hFE); `ratio%` is one in percent that may pass 100 (a
 * CTR), which a tolerance may not.
 */
type ListedUnit = 'Vac' | '°C' | 'K' | 's' | 'h' | 'J' | 'C' | 'mm' | 'nm' | 'N' | 'cd' | 'dB' | 'deg' | 'Ah' | 'ppm/°C²' | 'ratio%' | 'number';
export type Unit = PrefixedUnit | ListedUnit;

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface Quantity {
  /** In base units: ohms, farads, henries, volts, amps, watts, hertz; for a listed unit, the one it is named for. */
  value: number;
  unit: Unit;
}

/** Scale for each prefix: small ones as divisors, so `10u` is exactly 1e-5 rather than 9.999…e-6. */
const DIV: Record<string, number> = { p: 1e12, n: 1e9, u: 1e6, m: 1e3 };
const MUL: Record<string, number> = { '': 1, k: 1e3, M: 1e6, G: 1e9 };
// 12 significant digits drop binary dust (2.2 / 1e9 is 2.2000000000000003e-9) and nothing a rating states
const scale = (n: number, prefix: string): number => Number((prefix in DIV ? n / DIV[prefix]! : n * MUL[prefix]!).toPrecision(12));

/** Prefix spellings, folded to the canonical letter. Uppercase P/N/U only occur in all-caps BOMs and mean nothing else. */
const PREFIX_ALIAS: Record<string, string> = { p: 'p', P: 'p', n: 'n', N: 'n', u: 'u', U: 'u', m: 'm', k: 'k', K: 'k', M: 'M', G: 'G', meg: 'M', MEG: 'M', Meg: 'M' };

/** The prefixes each unit accepts: what a real part rating uses, and nothing a case slip could produce by accident. */
const ALLOWED: Record<PrefixedUnit, readonly string[]> = {
  'Ω': ['u', 'm', '', 'k', 'M', 'G'],
  F: ['p', 'n', 'u', 'm', ''],
  H: ['p', 'n', 'u', 'm', ''],
  V: ['m', '', 'k'],
  A: ['p', 'n', 'u', 'm', '', 'k'],
  W: ['u', 'm', '', 'k'],
  Hz: ['', 'k', 'M', 'G'],
};

/** Unit spellings after `foldEncodings` (which turns Ω into "ohm"), matched case-insensitively. */
const UNIT_TEXT: Record<PrefixedUnit, RegExp> = {
  'Ω': /^(ohm|r)$/i,
  F: /^f$/i,
  H: /^h$/i,
  V: /^v$/i,
  A: /^a$/i,
  W: /^w$/i,
  Hz: /^hz$/i,
};

const UNIT_NAME: Record<PrefixedUnit, string> = { 'Ω': 'resistance', F: 'capacitance', H: 'inductance', V: 'voltage', A: 'current', W: 'power', Hz: 'frequency' };
const EXAMPLE: Record<PrefixedUnit, string> = { 'Ω': '4.7k', F: '100nF', H: '10uH', V: '25V', A: '500mA', W: '0.1W', Hz: '16MHz' };

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const STANDARD = new RegExp(`^${NUM}(meg|MEG|Meg|[pPnNuUmkKMG])?([A-Za-z]*)$`);
/** RKM: the letter is the decimal point (`4K7`, `4R7`, `2n2`, `3V3`), and may lead (`R47` is 0.47, `R047` 0.047). */
const RKM = /^(\d*)([A-Za-z])(\d+)([A-Za-z]*)$/;
/** A fraction with its unit spelled out (`1/4W`, `1/8W`): how resistor power is commonly written. */
const FRACTION = /^(\d+)\/(\d+)([A-Za-z]+)$/;

/** Spelling → scale for each listed unit. Case matters: nothing here is guessed from a case slip. */
const LISTED: Record<ListedUnit, { name: string; example: string; text: Record<string, number>; signed?: boolean; magnitude?: boolean }> = {
  Vac: { name: 'AC voltage', example: '250Vac', text: { Vac: 1, VAC: 1, Vrms: 1, VRMS: 1, kVac: 1e3, kVAC: 1e3, kVrms: 1e3, kVRMS: 1e3 } },
  '°C': { name: 'temperature', example: '105°C', text: { '°C': 1, C: 1, degC: 1 }, signed: true },
  K: { name: 'temperature difference or B-value', example: '3950K', text: { K: 1 } },
  s: { name: 'time', example: '4ns', text: { s: 1, ms: 1e-3, us: 1e-6, ns: 1e-9, ps: 1e-12 } },
  h: { name: 'lifetime', example: '2000h', text: { h: 1, hr: 1, hrs: 1, hours: 1 } },
  J: { name: 'energy', example: '40J', text: { J: 1, mJ: 1e-3, kJ: 1e3 } },
  C: { name: 'charge', example: '10nC', text: { C: 1, uC: 1e-6, nC: 1e-9, pC: 1e-12 } },
  mm: { name: 'length', example: '2.54mm', text: { mm: 1, um: 1e-3, cm: 10, mil: 0.0254, '"': 25.4 } },
  nm: { name: 'wavelength', example: '620nm', text: { nm: 1, um: 1e3 } },
  N: { name: 'force', example: '160gf', text: { N: 1, gf: 0.00980665 } },
  cd: { name: 'luminous intensity', example: '200mcd', text: { cd: 1, mcd: 1e-3 } },
  dB: { name: 'sound level', example: '85dB', text: { dB: 1 } },
  deg: { name: 'angle', example: '120°', text: { '°': 1, deg: 1 } },
  Ah: { name: 'capacity', example: '220mAh', text: { Ah: 1, mAh: 1e-3 } },
  // a tuning fork's frequency falls on both sides of its turnover, so its coefficient is printed with and without the minus
  'ppm/°C²': { name: 'parabolic temperature coefficient', example: '-0.034ppm/°C²', text: { 'ppm/°C2': 1, 'ppm/C2': 1, 'ppm/K2': 1, 'ppm/°C^2': 1, 'ppm/C^2': 1, 'ppm/K^2': 1, 'ppm/(°C)2': 1 }, magnitude: true },
  'ratio%': { name: 'ratio in percent', example: '50%', text: { '%': 1 } },
  number: { name: 'plain number', example: '30', text: { '': 1 } },
};
const LISTED_RE = /^([+-]?)(\d+(?:\.\d+)?|\.\d+)(.*)$/;
const isListed = (u: Unit): u is ListedUnit => u in LISTED;

function parseListed(raw: string, unit: ListedUnit): Parsed<Quantity> {
  const spec = LISTED[unit];
  // minus signs as typeset (U+2212, en dash) are the minus sign
  const s = compact(raw).replace(/[−–]/g, '-');
  if (!s) return { ok: false, reason: `empty ${spec.name}` };
  const m = LISTED_RE.exec(s);
  const mul = m && Object.hasOwn(spec.text, m[3]!) ? spec.text[m[3]!] : undefined;
  if (!m || mul === undefined) {
    const bare = m && !m[3] ? `"${raw}" has no unit` : `"${raw}" is not ${an(spec.name)}`;
    return { ok: false, reason: `${bare}; write it like ${spec.example}` };
  }
  if (m[1] && !spec.signed && !(spec.magnitude && m[1] === '-')) return { ok: false, reason: `"${raw}": ${an(spec.name)} rating has no sign` };
  const value = Number((Number(m[2]) * mul).toPrecision(12)) * (m[1] === '-' && spec.signed ? -1 : 1);
  return { ok: true, value: { value: value === 0 ? 0 : value, unit } };
}

/** What a unit measures, for a message ("voltage"), and how to write one. */
export const unitName = (u: Unit): string => (isListed(u) ? LISTED[u].name : UNIT_NAME[u]);
export const unitExample = (u: Unit): string => (isListed(u) ? LISTED[u].example : EXAMPLE[u]);

/** "a" or "an" before a unit name. */
const an = (word: string): string => (/^[aeiou]/i.test(word) ? `an ${word}` : `a ${word}`);

/** Encodings folded (µ→u, Ω→ohm) and whitespace removed, except before a number that follows another word: `0805 22k` is never 80.5 MΩ, nor `10k 0603` 10.06 kΩ. */
function compact(text: string): string {
  return foldEncodings(text).replace(/(?<![\w.])\s+|\s+(?![\d.])/g, '');
}

function prefixProblem(unit: PrefixedUnit, prefix: string, raw: string): string | null {
  if (ALLOWED[unit].includes(prefix)) return null;
  if (unit === 'F' && prefix === 'M') {
    return `"${raw}" is ambiguous: M is mega in SI but micro in legacy capacitor notation (MF, MFD); write it as uF or mF`;
  }
  const name = prefix === '' ? 'no prefix' : `prefix "${prefix}"`;
  return `"${raw}": ${name} is not used for ${an(UNIT_NAME[unit])} rating (a case slip between m and M?); write it like ${EXAMPLE[unit]}`;
}

/**
 * Parse one rating in `unit`. A resistance may omit its unit (`10k`, `100`),
 * a capacitance or inductance may when a prefix carries the scale (`100n`,
 * `10u`); every other rating must name its unit (`25V`, `500mA`, `16MHz`).
 */
export function parseQuantity(text: string, unit: Unit): Parsed<Quantity> {
  const raw = text.trim();
  // `01W` may be 1W or a 0.1W that lost its point; `0805` is a chip size
  if (/^[-+−–]?0\d/.test(raw)) return { ok: false, reason: `"${raw}" starts with a zero, so it may have lost its decimal point; write it like ${unitExample(unit)}` };
  if (isListed(unit)) return parseListed(raw, unit);
  const s = compact(raw);
  if (!s) return { ok: false, reason: `empty ${UNIT_NAME[unit]}` };
  if (/^[-+±]/.test(s)) return { ok: false, reason: `"${raw}": ${an(UNIT_NAME[unit])} rating has no sign` };

  const rkm = RKM.exec(s);
  if (rkm) {
    const [, whole, letter, frac, tail] = rkm as unknown as [string, string, string, string, string];
    // The decimal-point letter is a prefix, R for ohms, or the unit's own symbol (3V3, 1A5, 0W25).
    let prefix: string | undefined;
    if (PREFIX_ALIAS[letter] !== undefined) prefix = PREFIX_ALIAS[letter];
    else if (unit === 'Ω' && /^r$/i.test(letter)) prefix = '';
    // a unit letter as the point needs a whole part (3V3, 0W25); a bare V5 or W25 is not a rating anyone writes
    else if (UNIT_TEXT[unit].test(letter) && unit !== 'Hz' && whole) prefix = '';
    if (prefix !== undefined) {
      if (tail && !UNIT_TEXT[unit].test(tail)) return { ok: false, reason: `"${raw}" is not ${an(UNIT_NAME[unit])} (unit "${tail}")` };
      // the same unit rule as below: "4K7" is a resistance, never a 4.7kV voltage
      const unitWritten = !!tail || UNIT_TEXT[unit].test(letter) || (unit === 'Ω' && /^r$/i.test(letter));
      if (!unitWritten && !(unit === 'Ω' || unit === 'F' || unit === 'H')) {
        return { ok: false, reason: `"${raw}" has no unit; write the ${UNIT_NAME[unit]} with its unit, like ${EXAMPLE[unit]}` };
      }
      const problem = prefixProblem(unit, prefix, raw);
      if (problem) return { ok: false, reason: problem };
      return { ok: true, value: { value: scale(Number(`${whole || '0'}.${frac}`), prefix), unit } };
    }
  }

  const frac = FRACTION.exec(s);
  if (frac) {
    const [, a, b, tail] = frac as unknown as [string, string, string, string];
    // the unit is required here: "1/4" alone could be any rating
    if (!UNIT_TEXT[unit].test(tail) || Number(b) === 0) return { ok: false, reason: `"${raw}" is not ${an(UNIT_NAME[unit])}; write it like ${EXAMPLE[unit]}` };
    return { ok: true, value: { value: Number(a) / Number(b), unit } };
  }

  const m = STANDARD.exec(s);
  if (!m) return { ok: false, reason: `"${raw}" is not ${an(UNIT_NAME[unit])}; write it like ${EXAMPLE[unit]}` };
  const [, num, pfx = '', rest = ''] = m as unknown as [string, string, string | undefined, string | undefined];
  let prefix = pfx ? PREFIX_ALIAS[pfx]! : '';
  let unitText = rest;
  // "100mF" splits as m + F; but a lone letter the regex took as a prefix may
  // be this unit's own symbol only for ohms' "R" (handled below), never a prefix.
  if (unitText && !UNIT_TEXT[unit].test(unitText)) {
    return { ok: false, reason: `"${raw}" is not ${an(UNIT_NAME[unit])} (unit "${pfx}${unitText}"); write it like ${EXAMPLE[unit]}` };
  }
  // Leaving the unit off is a convention only for resistance (any value),
  // capacitance and inductance (with a prefix: 100n, 10u). A "10k" voltage
  // would be read as 10kV, so every other rating must name its unit.
  if (!unitText && !(unit === 'Ω' || ((unit === 'F' || unit === 'H') && pfx))) {
    return { ok: false, reason: `"${raw}" has no unit; write the ${UNIT_NAME[unit]} with its unit, like ${EXAMPLE[unit]}` };
  }
  // Without a unit symbol, m and M carry the whole meaning: allowed only where both readings are distinct ratings (ohms).
  if (!unitText && (prefix === 'm' || prefix === 'M') && unit !== 'Ω') {
    return { ok: false, reason: `"${raw}" is ambiguous without its unit; write it like ${EXAMPLE[unit]}` };
  }
  const problem = prefixProblem(unit, prefix, raw);
  if (problem) return { ok: false, reason: problem };
  prefix = prefix ?? '';
  return { ok: true, value: { value: scale(Number(num), prefix), unit } };
}

/** Two parsed values are the same rating (float dust from the prefix multiply aside). */
export function sameQuantity(a: number, b: number): boolean {
  if (a === b) return true;
  return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
}

/**
 * A tolerance in percent: `1%`, `±1%`, `+/-0.5 %`, or an asymmetric
 * `+80/-20%` (read as its larger side; `toleranceSides` gives both, which a
 * comparison needs).
 */
export function parsePercent(text: string): Parsed<number> {
  return parseTolerance(text, '%', 100);
}

/** A tolerance or stability in parts per million: `±20ppm`, `10 ppm`. */
export function parsePpm(text: string): Parsed<number> {
  return parseTolerance(text, 'ppm', 1e6);
}

/** The two sides of an asymmetric tolerance (`+80/-20%`), or null when both sides are one number. */
export function toleranceSides(text: string): { plus: number; minus: number } | null {
  const m = new RegExp(`^([+-])${NUM}(?:%|ppm)?/([+-])${NUM}(?:%|ppm)$`, 'i').exec(compact(text.trim()));
  if (!m || m[1] === m[3]) return null;
  const [first, second] = [Number(m[2]), Number(m[4])];
  return m[1] === '+' ? { plus: first, minus: second } : { plus: second, minus: first };
}

function parseTolerance(text: string, suffix: '%' | 'ppm', max: number): Parsed<number> {
  const raw = text.trim();
  const s = compact(raw).replace(/^\+\/-|^\+-/, '±');
  if (!s) return { ok: false, reason: `empty tolerance` };
  const sfx = suffix === '%' ? '%' : '(?:ppm)';
  const sym = new RegExp(`^±?${NUM}${sfx}$`, 'i').exec(s);
  if (sym) {
    const v = Number(sym[1]);
    if (v > max || (suffix === '%' && v > 100)) return { ok: false, reason: `"${raw}" is not a plausible tolerance` };
    return { ok: true, value: v };
  }
  const asym = new RegExp(`^([+-])${NUM}${sfx}?/([+-])${NUM}${sfx}$`, 'i').exec(s);
  if (asym && asym[1] !== asym[3]) {
    const v = Math.max(Number(asym[2]), Number(asym[4]));
    if (v > max) return { ok: false, reason: `"${raw}" is not a plausible tolerance` };
    return { ok: true, value: v };
  }
  return { ok: false, reason: `"${raw}" is not a tolerance; write it like ${suffix === '%' ? '±1%' : '±20ppm'}` };
}

export interface Range {
  min: number;
  max: number;
  unit: Unit;
}

/**
 * A closed range: `-40°C..125°C`, `1.8V..3.6V`, `-40 to 85 °C`, `-40~85℃`.
 * The first end may leave its unit to the second. A range open on one side is
 * refused: `..125°C` says nothing about the cold end.
 */
export function parseRange(text: string, unit: Unit): Parsed<Range> {
  const raw = text.trim();
  const example = unit === '°C' ? '-40°C..125°C' : `${unitExample(unit)}..${unitExample(unit)}`;
  const bad = (why: string): Parsed<Range> => ({ ok: false, reason: `"${raw}" ${why}, like ${unit === 'V' ? '1.8V..3.6V' : example}` });
  // an en dash after an end and before a number is the datasheet's range dash (`-40°C–125°C`);
  // anywhere else, like a minus sign, it is read as one
  const s = raw.normalize('NFKC').replace(/([\d\p{L}°%])\s*–\s*(?=[+\-−–]?\d)/gu, '$1..').replace(/[−–]/g, '-');
  const parts = s.split(/\s*(?:\.{2,}|…|~|\bto\b)\s*/i);
  if (parts.length === 1) return bad('is not a range; write both ends');
  if (parts.length !== 2) return bad('is not one range; write two ends');
  if (!parts[0] || !parts[1]) return bad('is open on one side; the range needs both ends');
  const hi = parseQuantity(parts[1], unit);
  if (!hi.ok) return hi;
  let lo = parseQuantity(parts[0], unit);
  if (!lo.ok && /^[+-]?[\d.]+$/.test(parts[0])) {
    // `-40 to 85°C`: the unit is written once, at the end. In `1.8..3V3` it is
    // the decimal point too, so only its letters are borrowed, never the digits.
    const [, , letter, , tail] = RKM.exec(parts[1]) ?? [];
    lo = parseQuantity(parts[0] + (letter ? letter + tail : /[^\d.+\-\s].*$/.exec(parts[1])![0]), unit);
  }
  if (!lo.ok) return lo;
  if (lo.value.value > hi.value.value) return bad('runs backwards; write the lower end first');
  return { ok: true, value: { min: lo.value.value, max: hi.value.value, unit } };
}

/** A count: positions, rows, channels. Digits only; `2.5` and `two` are refused. */
export function parseCount(text: string): Parsed<number> {
  const raw = text.trim();
  if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) return { ok: false, reason: `"${raw}" is not a count; write a whole number like 4` };
  return { ok: true, value: Number(raw) };
}
