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

export type Unit = 'Ω' | 'F' | 'H' | 'V' | 'A' | 'W' | 'Hz';

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface Quantity {
  /** In base units: ohms, farads, henries, volts, amps, watts, hertz. */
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
const ALLOWED: Record<Unit, readonly string[]> = {
  'Ω': ['u', 'm', '', 'k', 'M', 'G'],
  F: ['p', 'n', 'u', 'm', ''],
  H: ['p', 'n', 'u', 'm', ''],
  V: ['m', '', 'k'],
  A: ['p', 'n', 'u', 'm', ''],
  W: ['m', ''],
  Hz: ['', 'k', 'M', 'G'],
};

/** Unit spellings after `foldEncodings` (which turns Ω into "ohm"), matched case-insensitively. */
const UNIT_TEXT: Record<Unit, RegExp> = {
  'Ω': /^(ohm|r)$/i,
  F: /^f$/i,
  H: /^h$/i,
  V: /^v$/i,
  A: /^a$/i,
  W: /^w$/i,
  Hz: /^hz$/i,
};

const UNIT_NAME: Record<Unit, string> = { 'Ω': 'resistance', F: 'capacitance', H: 'inductance', V: 'voltage', A: 'current', W: 'power', Hz: 'frequency' };
const EXAMPLE: Record<Unit, string> = { 'Ω': '4.7k', F: '100nF', H: '10uH', V: '25V', A: '500mA', W: '0.1W', Hz: '16MHz' };

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const STANDARD = new RegExp(`^${NUM}(meg|MEG|Meg|[pPnNuUmkKMG])?([A-Za-z]*)$`);
/** RKM: the letter is the decimal point (`4K7`, `4R7`, `2n2`, `3V3`). */
const RKM = /^(\d+)([A-Za-z])(\d+)([A-Za-z]*)$/;
/** A fraction with its unit spelled out (`1/4W`, `1/8W`): how resistor power is commonly written. */
const FRACTION = /^(\d+)\/(\d+)([A-Za-z]+)$/;

/** "a" or "an" before a unit name. */
const an = (word: string): string => (/^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`);

/** Whitespace removed, encodings folded (µ→u, Ω→ohm). */
function compact(text: string): string {
  return foldEncodings(text).replace(/\s+/g, '');
}

function prefixProblem(unit: Unit, prefix: string, raw: string): string | null {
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
    else if (UNIT_TEXT[unit].test(letter) && unit !== 'Hz') prefix = '';
    if (prefix !== undefined) {
      if (tail && !UNIT_TEXT[unit].test(tail)) return { ok: false, reason: `"${raw}" is not ${an(UNIT_NAME[unit])} (unit "${tail}")` };
      // the same unit rule as below: "4K7" is a resistance, never a 4.7kV voltage
      const unitWritten = !!tail || UNIT_TEXT[unit].test(letter) || (unit === 'Ω' && /^r$/i.test(letter));
      if (!unitWritten && !(unit === 'Ω' || unit === 'F' || unit === 'H')) {
        return { ok: false, reason: `"${raw}" has no unit; write the ${UNIT_NAME[unit]} with its unit, like ${EXAMPLE[unit]}` };
      }
      const problem = prefixProblem(unit, prefix, raw);
      if (problem) return { ok: false, reason: problem };
      return { ok: true, value: { value: scale(Number(`${whole}.${frac}`), prefix), unit } };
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
 * `+80/-20%` (read as its larger side, the bound a comparison needs).
 */
export function parsePercent(text: string): Parsed<number> {
  return parseTolerance(text, '%', 100);
}

/** A tolerance or stability in parts per million: `±20ppm`, `10 ppm`. */
export function parsePpm(text: string): Parsed<number> {
  return parseTolerance(text, 'ppm', 1e6);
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
