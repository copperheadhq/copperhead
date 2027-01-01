/**
 * The part-category registry (change add-structured-part-specs, design D3, D9):
 * one table says, for every category, which refdes prefixes it goes by, which
 * spec fields it requires, requires for one kind of part, or allows, how each
 * value is read, and what a substitute may differ in. Validation, rendering,
 * import, the comparator, the JSON Schema and the docs all iterate this table;
 * no category and no discriminator value has a code path of its own.
 */

import {
  parseCount,
  parsePercent,
  parsePpm,
  parseQuantity,
  parseRange,
  sameQuantity,
  toleranceSides,
  type Parsed,
  type Unit,
} from './units.js';
import { foldEncodings } from '../../memory/bom-table.js';

export const CATEGORIES = [
  'capacitor',
  'resistor',
  'inductor',
  'ferrite',
  'diode',
  'led',
  'transistor',
  'ic',
  'crystal',
  'oscillator',
  'connector',
  'switch',
  'relay',
  'fuse',
  'thermistor',
  'varistor',
  'optocoupler',
  'buzzer',
  'battery',
  'module',
  'mechanical',
  'other',
] as const;

export type PartCategory = (typeof CATEGORIES)[number];

export function isCategory(s: string): s is PartCategory {
  return (CATEGORIES as readonly string[]).includes(s);
}

/** Kinds that hold one reading; a conditioned field is one of these plus its conditions. */
export type PlainKind =
  /** `sign`: a sign the datasheet may print on a magnitude (`-4.5V` on a P-channel MOSFET, `±20V`), read and set aside. */
  | { kind: 'quantity'; unit: Unit; sign?: '-' | '±' }
  /** `of`: the unit a tolerance may be given in instead (`±0.25pF`), as a share of the category's primary rating. */
  | { kind: 'percent'; of?: Unit }
  | { kind: 'ppm' }
  | { kind: 'int' }
  /** Folded alias → canonical value. */
  | { kind: 'enum'; values: Record<string, string> }
  /**
   * Free text, or text of one shape: `read` returns its canonical form or
   * null. `set` text is a comma-separated list compared as a set, whose
   * members `covers` may rank.
   */
  | { kind: 'text'; read?: (s: string) => string | null; set?: boolean; covers?: (have: string, need: string) => boolean };

export interface Condition {
  /** What the condition is, for the message ("gate voltage"). */
  label: string;
  type: PlainKind;
  example: string;
}

export type FieldKind =
  | PlainKind
  | { kind: 'range'; unit: Unit }
  /** A rating that only means something under its test conditions: `45mΩ @ 4.5V`. */
  | { kind: 'conditioned'; of: PlainKind; conditions: readonly Condition[] };

/**
 * What a substitute's value must be, given the original's (design D13).
 * `substitutes` lists, per original value, the other values that may replace
 * it; a value always replaces itself.
 */
export type Rule = 'eq' | 'atLeast' | 'atMost' | 'contains' | { substitutes: Readonly<Record<string, readonly string[]>> };

export interface FieldSpec {
  /** The key under an entry's `specs`. */
  name: string;
  /** How a reader should call it in a message ("rated voltage"). */
  label: string;
  type: FieldKind;
  rule: Rule;
  /** A valid value, shown when the field is missing or unreadable. */
  example: string;
  /**
   * Read by `parts import` only from a column of its own name, never from a
   * loose token in the Value cell, where another field is what a token means
   * (a crystal's `12pF` is its load capacitance).
   */
  columnOnly?: boolean;
}

/** A parsed spec value: the canonical text and, for a number, its value in base units. */
export interface SpecValue {
  /** As written in the manifest. */
  raw: string;
  /** Canonical spelling for an enum (`NP0` → `C0G`) or shaped text; the raw text otherwise. */
  text: string;
  /** Base-unit number for a quantity, percent, ppm or int (a conditioned value's rating); absent otherwise. */
  value?: number;
  /** Each side of an asymmetric tolerance (`+80/-20%`); absent when both are `value`. */
  sides?: { plus: number; minus: number };
  /** A tolerance given in the rating's own unit (`±0.25pF`), in base units; `value` is then its percentage, once the rating is known. */
  absolute?: number;
  /** Written with a minus sign, which only a P-type part's magnitudes carry. */
  negative?: true;
  /** Both ends of a range, in base units. */
  range?: { min: number; max: number };
  /** A conditioned value's test conditions, in the registry's order. */
  conditions?: SpecValue[];
  /** Read from the design (D21), since the component does not state it. */
  from?: 'value' | 'footprint';
}

// ---- kinds ----
const q = (unit: Unit): PlainKind => ({ kind: 'quantity', unit });
const signed = (unit: Unit, sign: '-' | '±' = '-'): PlainKind => ({ kind: 'quantity', unit, sign });
const PERCENT: PlainKind = { kind: 'percent' };
const PPM: PlainKind = { kind: 'ppm' };
const INT: PlainKind = { kind: 'int' };
const TEXT: PlainKind = { kind: 'text' };
const SET: PlainKind = { kind: 'text', set: true };

const foldEnum = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** An enum from its canonical values plus alias → canonical pairs. */
const oneOf = (values: readonly string[], aliases: Record<string, string> = {}): PlainKind => ({
  kind: 'enum',
  values: { ...Object.fromEntries(values.map((v) => [foldEnum(v), v])), ...aliases },
});
const YES_NO = oneOf(['yes', 'no'], { true: 'yes', false: 'no' });

const at = (label: string, type: PlainKind, example: string): Condition => ({ label, type, example });
const cond = (of: PlainKind, ...conditions: Condition[]): FieldKind => ({ kind: 'conditioned', of, conditions });

/** `8x10mm`, `8×10 mm`: a can's diameter and height. */
const CAN_SIZE: PlainKind = {
  kind: 'text',
  read: (s) => {
    const m = /^(\d+(?:\.\d+)?)(?:mm)?[x×*](\d+(?:\.\d+)?)mm$/i.exec(s.replace(/\s+/g, ''));
    return m ? `${Number(m[1])}x${Number(m[2])}mm` : null;
  },
};
/** `0603` (a chip, imperial) or `3528-21` (an EIA metric case and its height code). */
const EIA_CASE: PlainKind = { kind: 'text', read: (s) => /^\d{4,5}$|^\d{4}-\d{2}$/.exec(s.trim())?.[0] ?? null };
/** `1=G,2=S,3=D`, in pin order. */
const PIN_MAP: PlainKind = {
  kind: 'text',
  read: (s) => {
    const pairs = s.split(',').map((p) => /^\s*([A-Za-z]?\d+)\s*=\s*([A-Za-z][A-Za-z0-9+-]*)\s*$/.exec(p));
    if (pairs.length < 2 || pairs.some((p) => !p)) return null;
    const byPin = new Map(pairs.map((p) => [p![1]!.toUpperCase(), p![2]!.toUpperCase()]));
    if (byPin.size !== pairs.length) return null; // one pin, two roles
    return [...byPin].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true })).map(([n, r]) => `${n}=${r}`).join(',');
  },
};
/** `1:1`, `1:2.5`. */
const RATIO: PlainKind = {
  kind: 'text',
  read: (s) => {
    const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(s.replace(/\s+/g, ''));
    return m && Number(m[1]) && Number(m[2]) ? `${Number(m[1])}:${Number(m[2])}` : null;
  },
};
/** `25/50`, `25/85°C`: the two temperatures a B-value is taken between. */
const TEMP_PAIR: PlainKind = {
  kind: 'text',
  read: (s) => {
    const m = /^(\d+)(?:°?C)?\/(\d+)(?:°?C)?$/i.exec(s.normalize('NFKC').replace(/\s+/g, ''));
    return m && Number(m[1]) < Number(m[2]) ? `${Number(m[1])}/${Number(m[2])}` : null;
  },
};
const WAVEFORM = oneOf(['10/1000us', '8/20us'], { '101000': '10/1000us', '820': '8/20us' });

/**
 * Enum aliases, keyed by the alias folded to lowercase alphanumerics. The
 * letter-O spellings (COG, NPO) are what most BOMs type; they name the same
 * class as C0G, and a reader that refused them would only teach people to
 * delete the field.
 */
const MLCC_DIELECTRICS = ['C0G', 'X5R', 'X6S', 'X6T', 'X7R', 'X7S', 'X7T', 'X7U', 'X8R', 'Y5V', 'Z5U'] as const;
const FILM_DIELECTRICS = ['PP', 'PET', 'PEN', 'PPS'] as const;
const DIELECTRIC = oneOf([...MLCC_DIELECTRICS, ...FILM_DIELECTRICS], { cog: 'C0G', np0: 'C0G', npo: 'C0G', polypropylene: 'PP', polyester: 'PET' });
/** Class 1 replaces any class 2; within class 2, a wider temperature range and a tighter drift replace a looser one. */
const DIELECTRIC_SUBS = {
  X5R: ['C0G', 'X7R', 'X8R'],
  X6S: ['C0G', 'X7R', 'X7S', 'X8R'],
  X6T: ['C0G', 'X6S', 'X7R', 'X7S', 'X7T', 'X8R'],
  X7R: ['C0G', 'X8R'],
  X7S: ['C0G', 'X7R', 'X8R'],
  X7T: ['C0G', 'X7R', 'X7S', 'X8R'],
  X7U: ['C0G', 'X7R', 'X7S', 'X7T', 'X8R'],
  X8R: ['C0G'],
  Y5V: ['C0G', 'X5R', 'X6S', 'X6T', 'X7R', 'X7S', 'X7T', 'X7U', 'X8R'],
  Z5U: ['C0G', 'X5R', 'X6S', 'X6T', 'X7R', 'X7S', 'X7T', 'X7U', 'X8R'],
};

interface FieldOptions {
  rule?: Rule;
  columnOnly?: boolean;
}
/** The rule a kind implies when a row states none: a range must contain the original's, a set must include it, the rest must be equal. */
const defaultRule = (type: FieldKind): Rule => (type.kind === 'range' || (type.kind === 'text' && type.set) ? 'contains' : 'eq');
const f = (name: string, label: string, type: FieldKind, example: string, opts: Rule | FieldOptions = {}): FieldSpec => {
  const o: FieldOptions = typeof opts === 'string' || 'substitutes' in opts ? { rule: opts } : opts;
  return { name, label, type, example, rule: o.rule ?? defaultRule(type), ...(o.columnOnly ? { columnOnly: true } : {}) };
};

/** Fields required, or values allowed, only when the discriminator has one of `is`. */
export interface WhenRule {
  is: readonly string[];
  require?: readonly string[];
  /** Sets of fields of which these parts must state at least one. */
  oneOf?: readonly (readonly string[])[];
  /** Field → the values of its enum that make sense for these parts. */
  restrict?: Readonly<Record<string, readonly string[]>>;
  /** Field → the shape its text must have for these parts, and an example. */
  shape?: Readonly<Record<string, { match: RegExp; example: string }>>;
}

export interface CategorySpec {
  /** Refdes prefixes that imply this category when the entry names none. */
  infer: readonly string[];
  /** A required enum field whose value selects the `when` rows. */
  discriminator?: string;
  required: readonly FieldSpec[];
  /** Sets of fields of which a part must state at least one. */
  oneOf?: readonly (readonly string[])[];
  when?: readonly WhenRule[];
  /** Fields that are not always required, whether or not a `when` row requires them. */
  optional: readonly FieldSpec[];
  /**
   * The spec field the entry's `value` states, when the value is a plain
   * rating (`10uF`, `4K7`): the two must agree, or the sheet and the order
   * name different parts.
   */
  primary?: string;
  /** The AEC standards that qualify these parts for automotive use; none where no listed one does. */
  aec?: readonly AecStandard[];
  /** Discriminator values whose ratings a datasheet prints negative. */
  negative?: readonly string[];
}

/** Integrated circuits, discrete semiconductors, passives. */
export type AecStandard = 'AEC-Q100' | 'AEC-Q101' | 'AEC-Q200';
const aecOf = (q: string): { standard: string; grade: number } | null => {
  const m = /^(AEC-Q\d+)(?:-G(\d))?$/.exec(q);
  return m ? { standard: m[1]!, grade: Number(m[2] ?? 0) } : null;
};

/** A part listed under `have` is also good for `need`: the same one, or the same AEC standard at a lower grade number, which is the wider temperature range. */
export function qualifies(have: string, need: string): boolean {
  const [h, n] = [aecOf(have), aecOf(need)];
  return h && n ? h.standard === n.standard && h.grade <= n.grade : have === need;
}

/**
 * Whether a project's required qualification is asked of a category: an AEC
 * standard only of the parts it covers (no resistor is AEC-Q100), any other of
 * every part.
 */
export function qualificationApplies(need: string, category: PartCategory | null): boolean {
  const aec = aecOf(need);
  return !aec || category === null || (REGISTRY[category].aec ?? []).some((s) => s === aec.standard);
}

/** Whether a part of `category` listed under `have` meets an applicable requirement. Where two standards cover a category, either does at the grade asked. */
export function meetsQualification(have: readonly string[], need: string, category: PartCategory | null): boolean {
  const aec = aecOf(need);
  const standards: readonly string[] = (aec && category && REGISTRY[category].aec) || [];
  return have.some((h) => qualifies(h, need) || (standards.includes(aecOf(h)?.standard ?? '') && aecOf(h)!.grade <= aec!.grade));
}

const tolerance = f('tolerance', 'tolerance', { kind: 'percent', of: 'F' }, '±10%', 'atMost');
const HZ = (example: string): Condition => at('test frequency', q('Hz'), example);
const VOLT = (label: string, example: string): Condition => at(label, q('V'), example);
const AMP = (label: string, example: string): Condition => at(label, q('A'), example);
const DEG = (example: string): Condition => at('temperature', q('°C'), example);

export const REGISTRY: Record<PartCategory, CategorySpec> = {
  capacitor: {
    infer: ['C'],
    aec: ['AEC-Q200'],
    discriminator: 'technology',
    required: [
      f('technology', 'technology', oneOf(['mlcc', 'aluminum', 'tantalum', 'polymer', 'film', 'supercap'], {
        ceramic: 'mlcc', aluminium: 'aluminum', aluminumelectrolytic: 'aluminum', aluminiumelectrolytic: 'aluminum', electrolytic: 'aluminum', edlc: 'supercap', supercapacitor: 'supercap',
      }), 'mlcc'),
      f('capacitance', 'capacitance', q('F'), '10uF'),
      f('voltage', 'rated voltage', q('V'), '25V', 'atLeast'),
      tolerance,
    ],
    when: [
      { is: ['mlcc'], require: ['dielectric'], restrict: { dielectric: MLCC_DIELECTRICS } },
      { is: ['aluminum'], require: ['ripple', 'lifetime', 'size', 'polarization'] },
      // a polymer is a can (`8x10mm`) or a chip (`7343-19`)
      { is: ['polymer'], require: ['ripple', 'lifetime', 'polarization'], oneOf: [['size', 'case']], shape: { case: { match: /-/, example: '7343-19' } } },
      { is: ['tantalum'], require: ['cathode', 'case'], shape: { case: { match: /-/, example: '3528-21' } } },
      { is: ['film'], require: ['dielectric'], restrict: { dielectric: FILM_DIELECTRICS } },
      { is: ['supercap'], require: ['esr', 'lifetime'] },
    ],
    optional: [
      f('dielectric', 'dielectric', DIELECTRIC, 'X7R', { substitutes: DIELECTRIC_SUBS }),
      f('ripple', 'ripple current', cond(q('A'), HZ('100kHz'), DEG('105°C')), '1.2A @ 100kHz, 105°C', 'atLeast'),
      f('lifetime', 'lifetime', cond(q('h'), DEG('105°C')), '2000h @ 105°C', 'atLeast'),
      f('size', 'can size', CAN_SIZE, '8x10mm'),
      f('polarization', 'polarization', oneOf(['polar', 'bipolar'], { nonpolar: 'bipolar' }), 'polar', { substitutes: { polar: ['bipolar'] } }),
      f('cathode', 'cathode', oneOf(['MnO2', 'polymer']), 'MnO2'),
      f('case', 'case', EIA_CASE, '3528-21'),
      f('esr', 'ESR', cond(q('Ω'), HZ('100kHz')), '50mΩ @ 100kHz', 'atMost'),
      f('thickness', 'thickness', q('mm'), '0.9mm', 'atMost'),
      f('safetyClass', 'safety class', oneOf(['X1', 'X2', 'Y1', 'Y2']), 'X2', { substitutes: { X2: ['X1', 'Y1', 'Y2'], X1: ['Y1'], Y2: ['Y1'] } }),
      f('softTermination', 'soft termination', YES_NO, 'yes', { substitutes: { no: ['yes'] } }),
      f('voltageAc', 'AC voltage rating', q('Vac'), '275Vac', 'atLeast'),
    ],
    primary: 'capacitance',
  },
  resistor: {
    infer: ['R', 'RN'],
    aec: ['AEC-Q200'],
    discriminator: 'type',
    required: [
      f('type', 'resistor type', oneOf(['general', 'array', 'current-sense'], { chip: 'general', network: 'array', shunt: 'current-sense' }), 'general'),
      f('resistance', 'resistance', q('Ω'), '10k'),
      f('tolerance', 'tolerance', PERCENT, '±1%', 'atMost'),
      f('power', 'rated power', q('W'), '0.1W', 'atLeast'),
      f('composition', 'composition', oneOf(['thick', 'thin', 'metal-film', 'metal-foil', 'wirewound', 'metal-element', 'carbon'], { thickfilm: 'thick', thinfilm: 'thin', carbonfilm: 'carbon' }), 'thick', {
        substitutes: { thick: ['thin', 'metal-film', 'metal-foil'], carbon: ['thick', 'thin', 'metal-film', 'metal-foil'], 'metal-film': ['thin', 'metal-foil'], thin: ['metal-foil'] },
      }),
    ],
    when: [
      { is: ['array'], require: ['circuit', 'elements'] },
      { is: ['current-sense'], require: ['terminals', 'tempco'] },
    ],
    optional: [
      f('circuit', 'array circuit', oneOf(['isolated', 'bussed', 'divider'], { bused: 'bussed' }), 'isolated'),
      f('elements', 'element count', INT, '4'),
      f('terminals', 'terminal count', INT, '4'),
      f('tempco', 'temperature coefficient', PPM, '±100ppm', 'atMost'),
      f('voltage', 'rated voltage', q('V'), '75V', 'atLeast'),
      f('features', 'features', SET, 'anti-sulfur'),
    ],
    primary: 'resistance',
  },
  inductor: {
    infer: ['L'],
    aec: ['AEC-Q200'],
    discriminator: 'type',
    required: [
      f('type', 'inductor type', oneOf(['power', 'rf', 'coupled', 'common-mode'], { cmc: 'common-mode', commonmodechoke: 'common-mode' }), 'power'),
      f('inductance', 'inductance', q('H'), '10uH'),
      f('current', 'rated current', q('A'), '1A', 'atLeast'),
    ],
    when: [
      { is: ['power'], require: ['isat', 'dcr', 'shielding'] },
      { is: ['rf'], require: ['srf', 'q'] },
      { is: ['coupled'], require: ['windings', 'turnsRatio'] },
      { is: ['common-mode'], require: ['lines', 'impedance'] },
    ],
    optional: [
      f('isat', 'saturation current', cond(q('A'), at('inductance drop', PERCENT, '30%')), '3A @ 30%', 'atLeast'),
      f('dcr', 'DC resistance', q('Ω'), '50mΩ', 'atMost'),
      f('shielding', 'shielding', oneOf(['shielded', 'semi-shielded', 'unshielded']), 'shielded', { substitutes: { unshielded: ['semi-shielded', 'shielded'], 'semi-shielded': ['shielded'] } }),
      f('srf', 'self-resonant frequency', q('Hz'), '1GHz', 'atLeast'),
      f('q', 'Q factor', cond(q('number'), HZ('100MHz')), '30 @ 100MHz', 'atLeast'),
      f('windings', 'winding count', INT, '2'),
      f('turnsRatio', 'turns ratio', RATIO, '1:1'),
      f('lines', 'line count', INT, '2'),
      f('impedance', 'common-mode impedance', cond(q('Ω'), HZ('100MHz')), '90Ω @ 100MHz', 'atLeast'),
      f('tolerance', 'tolerance', { kind: 'percent', of: 'H' }, '±20%', 'atMost'),
      f('irms', 'RMS current', cond(q('A'), at('temperature rise', q('K'), '40K')), '2A @ 40K', 'atLeast'),
      f('core', 'core material', oneOf(['ferrite', 'iron-powder', 'metal-composite', 'ceramic', 'air']), 'ferrite'),
    ],
    primary: 'inductance',
  },
  ferrite: {
    infer: ['FB'],
    aec: ['AEC-Q200'],
    required: [
      f('impedance', 'impedance', cond(q('Ω'), HZ('100MHz')), '600Ω @ 100MHz'),
      f('current', 'rated current', q('A'), '500mA', 'atLeast'),
      f('dcr', 'DC resistance', q('Ω'), '200mΩ', 'atMost'),
    ],
    optional: [
      f('impedanceAtBias', 'impedance under DC bias', cond(q('Ω'), AMP('bias current', '500mA')), '300Ω @ 500mA', 'atLeast'),
      f('lines', 'line count', INT, '1'),
    ],
  },
  diode: {
    infer: ['D'],
    aec: ['AEC-Q101'],
    discriminator: 'type',
    required: [
      f('type', 'diode type', oneOf(['rectifier', 'schottky', 'zener', 'tvs', 'switching', 'bridge'], { esd: 'tvs', smallsignal: 'switching', bridgerectifier: 'bridge' }), 'schottky'),
      f('voltage', 'reverse/working voltage', q('V'), '40V', 'atLeast'),
      f('current', 'rated current', q('A'), '1A', 'atLeast'),
    ],
    when: [
      { is: ['schottky'], require: ['forwardVoltage', 'leakage'] },
      { is: ['zener'], require: ['zenerVoltage', 'tolerance', 'power'] },
      { is: ['tvs'], require: ['standoff', 'breakdown', 'clamp', 'peakPower', 'polarity'] },
      { is: ['switching'], require: ['trr'] },
    ],
    optional: [
      f('forwardVoltage', 'forward voltage', cond(q('V'), AMP('forward current', '1A')), '0.5V @ 1A', 'atMost'),
      f('leakage', 'reverse leakage', cond(q('A'), VOLT('reverse voltage', '40V')), '100uA @ 40V', 'atMost'),
      f('zenerVoltage', 'zener voltage', cond(q('V'), AMP('test current', '5mA')), '5.1V @ 5mA'),
      f('tolerance', 'tolerance', PERCENT, '±5%', 'atMost'),
      f('power', 'rated power', q('W'), '0.5W', 'atLeast'),
      f('standoff', 'standoff voltage', q('V'), '5V'),
      f('breakdown', 'breakdown voltage', q('V'), '6V', 'atLeast'),
      f('clamp', 'clamping voltage', cond(q('V'), AMP('peak pulse current', '10A')), '9.2V @ 10A', 'atMost'),
      f('peakPower', 'peak pulse power', cond(q('W'), at('waveform', WAVEFORM, '10/1000us')), '400W @ 10/1000us', 'atLeast'),
      f('polarity', 'polarity', oneOf(['uni', 'bi'], { unidirectional: 'uni', bidirectional: 'bi' }), 'uni'),
      f('trr', 'reverse recovery time', q('s'), '4ns', 'atMost'),
      f('channels', 'channel count', INT, '1'),
      f('capacitance', 'junction capacitance', q('F'), '1pF', 'atMost'),
    ],
  },
  led: {
    infer: ['LED'],
    discriminator: 'color',
    required: [
      f('color', 'color', oneOf(['red', 'orange', 'amber', 'yellow', 'green', 'blue', 'white', 'ir', 'uv', 'rgb'], { infrared: 'ir', ultraviolet: 'uv' }), 'red'),
      f('forwardVoltage', 'forward voltage', cond(q('V'), AMP('forward current', '20mA')), '2V @ 20mA'),
      f('current', 'rated current', q('A'), '20mA', 'atLeast'),
    ],
    when: [
      { is: ['red', 'orange', 'amber', 'yellow', 'green', 'blue', 'ir', 'uv'], require: ['wavelength'] },
      { is: ['white'], require: ['cct'] },
      { is: ['rgb'], require: ['topology'] },
    ],
    optional: [
      f('wavelength', 'wavelength', cond(q('nm'), at('dominant or peak', oneOf(['dominant', 'peak']), 'dominant')), '620nm @ dominant'),
      f('cct', 'color temperature', q('K'), '4000K'),
      f('topology', 'topology', oneOf(['common-anode', 'common-cathode']), 'common-anode'),
      f('intensity', 'luminous intensity', cond(q('cd'), AMP('forward current', '20mA')), '200mcd @ 20mA', 'atLeast'),
      f('viewingAngle', 'viewing angle', q('deg'), '120°', 'eq'),
    ],
  },
  transistor: {
    infer: ['Q'],
    aec: ['AEC-Q101'],
    discriminator: 'type',
    required: [
      f('type', 'transistor type', oneOf(['npn', 'pnp', 'n-mosfet', 'p-mosfet', 'n-jfet', 'p-jfet', 'igbt', 'digital'], {
        nmos: 'n-mosfet', nchannel: 'n-mosfet', nch: 'n-mosfet', nfet: 'n-mosfet',
        pmos: 'p-mosfet', pchannel: 'p-mosfet', pch: 'p-mosfet', pfet: 'p-mosfet', prebiased: 'digital',
      }), 'n-mosfet'),
      f('voltage', 'Vce/Vds rating', signed('V'), '30V', 'atLeast'),
      f('current', 'Ic/Id rating', signed('A'), '5A', 'atLeast'),
      f('pinMap', 'pin map', PIN_MAP, '1=G,2=S,3=D'),
    ],
    when: [
      { is: ['n-mosfet', 'p-mosfet'], require: ['rdsOn', 'vgsTh'] },
      { is: ['npn', 'pnp'], require: ['hfe'] },
      { is: ['digital'], require: ['r1', 'r2'] },
    ],
    optional: [
      f('rdsOn', 'on-resistance', cond(q('Ω'), at('gate voltage', signed('V'), '4.5V')), '45mΩ @ 4.5V', 'atMost'),
      f('vgsTh', 'gate threshold voltage', cond(signed('V'), at('drain current', signed('A'), '250uA')), '1.5V @ 250uA', 'atMost'),
      f('hfe', 'current gain', cond(q('number'), at('collector current', signed('A'), '2mA')), '200 @ 2mA', 'atLeast'),
      f('r1', 'base resistor', q('Ω'), '10k', { columnOnly: true }),
      f('r2', 'base-emitter resistor', q('Ω'), '47k', { columnOnly: true }),
      f('power', 'rated power', q('W'), '1W', 'atLeast'),
      f('qg', 'gate charge', cond(q('C'), at('gate voltage', signed('V'), '4.5V')), '10nC @ 4.5V', 'atMost'),
      f('vgsMax', 'maximum gate voltage', signed('V', '±'), '20V', 'atLeast'),
    ],
    negative: ['pnp', 'p-mosfet', 'p-jfet', 'digital'],
  },
  ic: {
    infer: ['U', 'IC'],
    aec: ['AEC-Q100'],
    required: [],
    optional: [f('supplyRange', 'supply range', { kind: 'range', unit: 'V' }, '1.8V..3.6V'), f('outputVoltage', 'output voltage', q('V'), '3.3V')],
  },
  crystal: {
    infer: ['Y'],
    aec: ['AEC-Q200'],
    discriminator: 'type',
    required: [
      f('type', 'type', oneOf(['crystal', 'resonator'], { xtal: 'crystal', ceramicresonator: 'resonator' }), 'crystal'),
      f('frequency', 'frequency', q('Hz'), '16MHz'),
    ],
    when: [
      { is: ['crystal'], require: ['loadCapacitance', 'tolerance', 'esr', 'mode'], oneOf: [['stability', 'parabolic']] },
      { is: ['resonator'], require: ['builtInCaps'] },
    ],
    optional: [
      f('loadCapacitance', 'load capacitance', q('F'), '12pF'),
      f('tolerance', 'frequency tolerance', PPM, '±20ppm', 'atMost'),
      f('stability', 'frequency stability', PPM, '±30ppm', 'atMost'),
      // how a 32.768 kHz tuning fork's drift is given, in place of a ±ppm over temperature
      f('parabolic', 'parabolic temperature coefficient', q('ppm/°C²'), '-0.034ppm/°C²', 'atMost'),
      f('esr', 'ESR', q('Ω'), '60Ω', 'atMost'),
      f('mode', 'oscillation mode', oneOf(['fundamental', '3rd-overtone'], { thirdovertone: '3rd-overtone' }), 'fundamental'),
      f('builtInCaps', 'built-in capacitance', q('F'), '15pF', { columnOnly: true }),
      f('driveLevel', 'drive level', q('W'), '100uW', 'atLeast'),
      f('aging', 'aging', PPM, '±3ppm', { rule: 'atMost', columnOnly: true }),
    ],
    primary: 'frequency',
  },
  oscillator: {
    infer: ['OSC'],
    aec: ['AEC-Q100', 'AEC-Q200'],
    discriminator: 'type',
    required: [
      f('type', 'oscillator type', oneOf(['xo', 'tcxo', 'vcxo', 'ocxo', 'mems']), 'xo'),
      f('frequency', 'frequency', q('Hz'), '25MHz'),
      f('supplyRange', 'supply range', { kind: 'range', unit: 'V' }, '1.8V..3.6V'),
      f('output', 'output type', oneOf(['cmos', 'clipped-sine', 'lvds', 'lvpecl', 'hcsl'], { hcmos: 'cmos', lvcmos: 'cmos' }), 'cmos'),
      f('pin1', 'pin 1 function', oneOf(['oe', 'standby', 'nc']), 'oe'),
    ],
    when: [{ is: ['vcxo'], require: ['pullRange'] }],
    optional: [
      f('pullRange', 'pull range', PPM, '±50ppm', { rule: 'atLeast', columnOnly: true }),
      f('stability', 'frequency stability', PPM, '±25ppm', 'atMost'),
      f('current', 'supply current', q('A'), '5mA', 'atMost'),
    ],
    primary: 'frequency',
  },
  connector: {
    infer: ['J', 'P', 'CN', 'CON', 'USB'],
    required: [
      f('series', 'series', TEXT, 'PH'),
      f('positions', 'position count', INT, '4'),
      f('rows', 'row count', INT, '1'),
      f('pitch', 'pitch', q('mm'), '2mm'),
      f('orientation', 'orientation', oneOf(['vertical', 'right-angle'], { straight: 'vertical', horizontal: 'right-angle' }), 'vertical'),
    ],
    optional: [
      f('current', 'rated current', q('A'), '2A', 'atLeast'),
      f('voltage', 'rated voltage', q('V'), '100V', 'atLeast'),
      f('voltageAc', 'AC voltage rating', q('Vac'), '250Vac', 'atLeast'),
      // a screw terminal has none
      f('gender', 'gender', oneOf(['male', 'female', 'hermaphroditic'], { plug: 'male', header: 'male', receptacle: 'female', socket: 'female' }), 'male'),
      f('plating', 'contact plating', oneOf(['gold', 'tin', 'silver', 'nickel']), 'tin'),
      f('matingMpn', 'mating part number', TEXT, 'PHR-4'),
    ],
  },
  switch: {
    infer: ['SW', 'S', 'BTN'],
    discriminator: 'type',
    required: [f('type', 'switch type', oneOf(['tactile', 'slide', 'dip', 'rotary'], { tact: 'tactile' }), 'tactile')],
    when: [
      { is: ['tactile'], require: ['force', 'height'] },
      { is: ['slide', 'dip'], require: ['positions', 'form'] },
    ],
    optional: [
      f('force', 'operating force', q('N'), '160gf'),
      f('height', 'height', q('mm'), '4.3mm'),
      f('positions', 'position count', INT, '2'),
      f('form', 'contact form', oneOf(['SPST', 'SPDT', 'DPDT']), 'SPDT'),
      f('current', 'rated current', q('A'), '50mA', 'atLeast'),
      f('voltage', 'rated voltage', q('V'), '12V', 'atLeast'),
      f('voltageAc', 'AC voltage rating', q('Vac'), '250Vac', 'atLeast'),
    ],
  },
  relay: {
    infer: ['K'],
    required: [f('coilVoltage', 'coil voltage', q('V'), '5V'), f('form', 'contact form', oneOf(['1A', '1B', '1C', '2A', '2B', '2C'], { spstno: '1A', spstnc: '1B', spdt: '1C', dpstno: '2A', dpstnc: '2B', dpdt: '2C' }), '1C')],
    oneOf: [['contactRatingAc', 'contactRatingDc']],
    optional: [
      f('contactRatingAc', 'AC contact rating', cond(q('A'), at('AC voltage', q('Vac'), '250Vac')), '10A @ 250Vac', 'atLeast'),
      f('contactRatingDc', 'DC contact rating', cond(q('A'), VOLT('DC voltage', '30V')), '10A @ 30V', 'atLeast'),
      f('coilResistance', 'coil resistance', q('Ω'), '70Ω'),
      f('latching', 'latching', YES_NO, 'no'),
    ],
  },
  fuse: {
    infer: ['F'],
    aec: ['AEC-Q200'],
    discriminator: 'type',
    required: [
      f('type', 'fuse type', oneOf(['fuse', 'resettable'], { ptc: 'resettable', polyfuse: 'resettable' }), 'fuse'),
    ],
    oneOf: [['voltage', 'voltageAc']],
    when: [
      { is: ['fuse'], require: ['current', 'speed', 'breakingCapacity'] },
      { is: ['resettable'], require: ['holdCurrent', 'tripCurrent'] },
    ],
    optional: [
      f('current', 'rated current', q('A'), '500mA'),
      f('voltage', 'rated voltage', q('V'), '16V', 'atLeast'),
      f('voltageAc', 'AC voltage rating', q('Vac'), '250Vac', 'atLeast'),
      f('speed', 'speed', oneOf(['fast', 'slow'], { fastacting: 'fast', slowblow: 'slow', timedelay: 'slow' }), 'fast'),
      f('breakingCapacity', 'breaking capacity', q('A'), '50A', 'atLeast'),
      // both fall as the part heats up
      f('holdCurrent', 'hold current', cond(q('A'), DEG('23°C')), '500mA @ 23°C'),
      f('tripCurrent', 'trip current', cond(q('A'), DEG('23°C')), '1A @ 23°C', 'atMost'),
      f('i2t', 'melting I²t', TEXT, '0.05 A²s'),
      f('timeToTrip', 'time to trip', cond(q('s'), AMP('fault current', '8A')), '100ms @ 8A', 'atMost'),
    ],
  },
  thermistor: {
    infer: ['RT', 'TH'],
    aec: ['AEC-Q200'],
    discriminator: 'type',
    required: [
      f('type', 'thermistor type', oneOf(['ntc', 'ptc']), 'ntc'),
      f('resistance', 'resistance at 25 °C', q('Ω'), '10k'),
      f('tolerance', 'tolerance', PERCENT, '±1%', 'atMost'),
    ],
    when: [{ is: ['ntc'], require: ['bValue'] }],
    optional: [
      f('bValue', 'B-value', cond(q('K'), at('temperature pair', TEMP_PAIR, '25/50')), '3950K @ 25/50'),
      f('power', 'rated power', q('W'), '0.1W', 'atLeast'),
      f('switchTemperature', 'switch temperature', q('°C'), '120°C'),
    ],
    primary: 'resistance',
  },
  varistor: {
    infer: [],
    aec: ['AEC-Q200'],
    required: [
      f('acVoltage', 'maximum AC voltage', q('Vac'), '275Vac'),
      f('varistorVoltage', 'varistor voltage', q('V'), '430V'),
      f('surgeCurrent', 'surge current (8/20 µs)', q('A'), '4500A', 'atLeast'),
      f('energy', 'energy', q('J'), '80J', 'atLeast'),
    ],
    optional: [f('clampVoltage', 'clamping voltage', q('V'), '710V', 'atMost')],
  },
  optocoupler: {
    infer: [],
    required: [
      f('output', 'output type', oneOf(['transistor', 'darlington', 'logic', 'triac'], { phototransistor: 'transistor' }), 'transistor'),
      f('channels', 'channel count', INT, '1'),
      f('ctr', 'current transfer ratio', cond(q('ratio%'), AMP('LED current', '5mA')), '50% @ 5mA', 'atLeast'),
      f('isolation', 'isolation voltage', q('Vac'), '5000Vrms', 'atLeast'),
    ],
    optional: [],
  },
  buzzer: {
    infer: ['BZ', 'LS'],
    required: [
      f('type', 'buzzer type', oneOf(['magnetic', 'piezo']), 'piezo'),
      f('drive', 'drive', oneOf(['self-drive', 'external'], { active: 'self-drive', passive: 'external' }), 'external'),
      f('voltage', 'rated voltage', q('V'), '5V'),
      f('frequency', 'resonant frequency', q('Hz'), '4kHz'),
    ],
    optional: [f('spl', 'sound level', q('dB'), '85dB', 'atLeast')],
  },
  battery: {
    infer: ['BT', 'BAT'],
    required: [
      f('chemistry', 'chemistry', oneOf(['lithium', 'li-ion', 'li-po', 'lifepo4', 'alkaline', 'nimh', 'silver-oxide', 'zinc-air'], { lithiumion: 'li-ion', lipoly: 'li-po', lithiumpolymer: 'li-po' }), 'lithium'),
      f('size', 'size', TEXT, 'CR2032'),
      f('voltage', 'nominal voltage', q('V'), '3V'),
    ],
    optional: [f('capacity', 'capacity', q('Ah'), '220mAh', 'atLeast')],
  },
  module: { infer: [], required: [], optional: [f('certifications', 'certifications', SET, 'FCC ID, CE')] },
  mechanical: { infer: ['H', 'MH', 'FID', 'TP'], required: [], optional: [] },
  other: { infer: [], required: [], optional: [] },
};

/**
 * Prefixes that more than one category legitimately uses, and the categories
 * each may be: `D` is a diode or an LED, `U` is whatever package the sheet put
 * there. An entry may state any of these without a finding; with no stated
 * category, an ambiguous prefix infers nothing (the reader is asked).
 */
const SHARED: Record<string, readonly PartCategory[] | 'any'> = {
  R: ['resistor', 'thermistor', 'varistor'],
  D: ['diode', 'led'],
  L: ['inductor', 'ferrite'],
  FB: ['ferrite', 'inductor'],
  Y: ['crystal', 'oscillator'],
  X: ['crystal', 'oscillator', 'connector'],
  F: ['fuse', 'ferrite'],
  TP: ['mechanical', 'connector'],
  U: 'any',
  IC: 'any',
  K: 'any',
  M: 'any',
};

/** Prefixes whose category is not certain from the letter alone, so none is inferred. */
const NO_INFERENCE = new Set(['X']);

const BY_PREFIX: Map<string, PartCategory> = (() => {
  const m = new Map<string, PartCategory>();
  for (const c of CATEGORIES) for (const p of REGISTRY[c].infer) m.set(p, c);
  return m;
})();

/** The category a refdes prefix implies, or null when the prefix is unknown or shared without a default. */
export function inferCategory(prefix: string): PartCategory | null {
  const p = prefix.toUpperCase();
  if (NO_INFERENCE.has(p)) return null;
  return BY_PREFIX.get(p) ?? null;
}

/**
 * Whether a stated category is believable for a refdes prefix: `C5` stated
 * as a resistor is not. An unknown prefix accepts any category, since there
 * is nothing to contradict, and `other` fits every prefix, so the registry is
 * never a dead end for a part it has no category for.
 */
export function categoryFitsPrefix(category: PartCategory, prefix: string): boolean {
  if (category === 'other') return true;
  const p = prefix.toUpperCase();
  const shared = SHARED[p];
  if (shared === 'any') return true;
  if (shared) return shared.includes(category);
  const implied = BY_PREFIX.get(p);
  return implied === undefined || implied === category;
}

/** The sets of fields of which one part must state at least one: the category's, and those its discriminator value adds. */
export const oneOfSets = (category: PartCategory, discriminatorValue: string | undefined): readonly (readonly string[])[] => [...(REGISTRY[category].oneOf ?? []), ...(whenOf(category, discriminatorValue)?.oneOf ?? [])];

/** Every field the category knows, required first. */
export function fieldsOf(category: PartCategory): readonly FieldSpec[] {
  return [...REGISTRY[category].required, ...REGISTRY[category].optional];
}

export function fieldOf(category: PartCategory, name: string): FieldSpec | undefined {
  return fieldsOf(category).find((x) => x.name === name);
}

/** The `when` row a discriminator value selects, if any. */
export function whenOf(category: PartCategory, discriminatorValue: string | undefined): WhenRule | undefined {
  return discriminatorValue === undefined ? undefined : REGISTRY[category].when?.find((w) => w.is.includes(discriminatorValue));
}

/** The fields one part must state: the category's, and those its discriminator value adds. */
export function requiredFields(category: PartCategory, discriminatorValue: string | undefined): readonly FieldSpec[] {
  const extra = whenOf(category, discriminatorValue)?.require ?? [];
  return [...REGISTRY[category].required, ...extra.map((n) => fieldOf(category, n)!)];
}

/** An enum's canonical values, in registry order. */
export const enumValues = (t: Extract<PlainKind, { kind: 'enum' }>): string[] => [...new Set(Object.values(t.values))];

/** Whether a reading, or a condition of it, was written with a minus sign. */
export const isNegative = (v: SpecValue): boolean => !!v.negative || (v.conditions ?? []).some(isNegative);

/** A set's members, folded for comparison and in a stable order. */
export const setMembers = (text: string): string[] =>
  [...new Set(text.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean))].sort();

function parsePlain(t: PlainKind, label: string, example: string, raw: string): Parsed<SpecValue> {
  const text = raw.trim();
  if (!text) return { ok: false, reason: `${label} is empty` };
  const number = (r: Parsed<number>): Parsed<SpecValue> => (r.ok ? { ok: true, value: { raw, text, value: r.value } } : r);
  const tolerance = (r: Parsed<number>): Parsed<SpecValue> => {
    const sides = r.ok ? toleranceSides(text) : null;
    return r.ok ? { ok: true, value: { raw, text, value: r.value, ...(sides ? { sides } : {}) } } : r;
  };
  switch (t.kind) {
    case 'quantity': {
      const sign = t.sign ? /^(?:([-−–])|±|\+\/-)\s*(?=[\d.])/.exec(text) : null;
      const read = sign && (sign[1] || t.sign === '±') ? sign : null;
      const r = parseQuantity(read ? text.slice(read[0].length) : text, t.unit);
      return r.ok ? { ok: true, value: { raw, text, value: r.value.value, ...(read?.[1] ? { negative: true } : {}) } } : r;
    }
    case 'percent': {
      // the sign is required: `0.25pF` on its own is a capacitance
      const own = t.of ? /^(?:±|\+\/?-)\s*(?=[\d.])/.exec(text) : null;
      const r = own && parseQuantity(text.slice(own[0].length), t.of!);
      return r?.ok ? { ok: true, value: { raw, text, absolute: r.value.value } } : tolerance(parsePercent(text));
    }
    case 'ppm':
      return tolerance(parsePpm(text));
    case 'int':
      return number(parseCount(text));
    case 'enum': {
      const k = foldEnum(foldEncodings(text));
      if (Object.hasOwn(t.values, k)) return { ok: true, value: { raw, text: t.values[k]! } };
      return { ok: false, reason: `"${text}" is not a known ${label}; use one of ${enumValues(t).join(', ')}` };
    }
    case 'text': {
      if (t.set) return { ok: true, value: { raw, text: setMembers(text).join(', ') } };
      if (!t.read) return { ok: true, value: { raw, text } };
      const canon = t.read(text);
      return canon === null ? { ok: false, reason: `"${text}" is not a ${label}; write it like ${example}` } : { ok: true, value: { raw, text: canon } };
    }
  }
}

function parseConditioned(field: FieldSpec, t: Extract<FieldKind, { kind: 'conditioned' }>, raw: string): Parsed<SpecValue> {
  const text = raw.trim();
  if (!text) return { ok: false, reason: `${field.label} is empty` };
  const [main = '', ...rest] = text.split('@').map((s) => s.trim());
  if (rest.length > 1) return { ok: false, reason: `"${text}" has more than one "@"; write it like "${field.example}"` };
  const rating = parsePlain(t.of, field.label, field.example.split('@')[0]!.trim(), main);
  if (!rating.ok) return rating;
  const names = t.conditions.map((c) => c.label).join(' and ');
  const rewrite = `${main} @ ${t.conditions.map((c) => c.example).join(', ')}`;
  const given = (rest[0] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!given.length) return { ok: false, reason: `${field.label} needs its ${names}, like "${rewrite}"` };
  // each condition has its own kind, so the order they are written in does not matter
  const found: (SpecValue | undefined)[] = t.conditions.map(() => undefined);
  for (const g of given) {
    const slot = t.conditions.findIndex((c, i) => !found[i] && parsePlain(c.type, c.label, c.example, g).ok);
    if (slot === -1) return { ok: false, reason: `"${g}" is not a condition of ${field.label}, which needs its ${names}, like "${rewrite}"` };
    const r = parsePlain(t.conditions[slot]!.type, '', '', g);
    if (r.ok) found[slot] = r.value;
  }
  const missing = t.conditions.filter((_, i) => !found[i]);
  if (missing.length) return { ok: false, reason: `${field.label} also needs its ${missing.map((c) => c.label).join(' and ')}, like "${field.example}"` };
  return { ok: true, value: { ...rating.value, raw, conditions: found as SpecValue[] } };
}

/** Read one spec value by its field's kind. The only place a spec value is interpreted. */
export function parseField(field: FieldSpec, raw: string): Parsed<SpecValue> {
  const t = field.type;
  if (t.kind === 'conditioned') return parseConditioned(field, t, raw);
  if (t.kind === 'range') {
    const r = parseRange(raw, t.unit);
    return r.ok ? { ok: true, value: { raw, text: raw.trim(), range: { min: r.value.min, max: r.value.max } } } : r;
  }
  return parsePlain(t, field.label, field.example, raw);
}

/**
 * The rating of a conditioned field written without its condition (`45mΩ`
 * for an on-resistance), or null. An import uses it to say what the token
 * would be, since it may not write it.
 */
export function bareRating(field: FieldSpec, raw: string): SpecValue | null {
  if (field.type.kind !== 'conditioned') return null;
  const r = parsePlain(field.type.of, field.label, field.example, raw);
  return r.ok ? r.value : null;
}

/** How far a tolerance reaches each way. */
export const bothSides = (v: SpecValue): { plus: number; minus: number } | null => v.sides ?? (v.value === undefined ? null : { plus: v.value, minus: v.value });

/**
 * The part's own rating in its Value cell, which often says more (`10uF 25V`,
 * `22k 1%`, `1uF/25V X5R`): every reading it could be, or none. A bare number
 * is a rating only when it comes first and is not a chip size.
 */
export const ratingsInValue = (category: PartCategory, value: string): number[] => readingsInValue(category, value).map((v) => v.value!);

/**
 * A comma between digits (`4,7k`, `0,1uF`, `1,000uF`): a decimal comma or a
 * thousands separator, which the text cannot tell apart. Splitting on it would
 * read a different rating, and the unit parser refuses it in a spec, so a Value
 * holding one says nothing (design D4). A comma beside a chip size
 * (`0402,100nF`, `0R01,2512`) only separates the two.
 */
export const hasDigitComma = (value: string): boolean =>
  value.split(/[\s;/]+/).some((chunk) => {
    const pieces = chunk.split(',');
    return pieces.some((after, i) => {
      const before = pieces[i - 1];
      return before !== undefined && /\d$/.test(before) && /^\d/.test(after) && !CHIP_SIZE.test(before) && !CHIP_SIZE.test(after);
    });
  });

/**
 * A thermistor's B-value in its Value cell (`NTC 3950K`, `10k 3435K`): four or
 * more digits and a capital K, which a datasheet writes for kelvin. Read as a
 * resistance it would be 3.95 MΩ, a wrong rating that fills the required field
 * and fails a correct `10k` alternate, so it is never read as the resistance.
 * A thermistor's resistance is written `10k`, `4k7` or `100k`, never as
 * thousands of kilohms.
 */
export const isBValueToken = (category: PartCategory, token: string): boolean =>
  category === 'thermistor' && /^\d{4,}(?:\.\d+)?K$/.test(token.trim());

/** A Value token with too few digits for a B-value: a thermistor's `10K` is its resistance, never 10 kelvin. */
export const tooShortForBValue = (token: string): boolean => !/\d{4}/.test(token);

function readingsInValue(category: PartCategory, value: string): SpecValue[] {
  const primary = REGISTRY[category].primary;
  if (!primary || hasDigitComma(value)) return [];
  if (category === 'thermistor') {
    // dropped in place, so the separators around it (`10K/3950K`) still split the rest
    value = value.replace(/[^\s,;/]+/g, (t) => (isBValueToken(category, t) ? ' ' : t));
    if (!value.trim()) return [];
  }
  const field = fieldOf(category, primary)!;
  const read = (s: string): SpecValue[] => {
    const r = parseField(field, s);
    return r.ok && r.value.value !== undefined ? [r.value] : [];
  };
  const whole = read(value);
  if (whole.length) return whole;
  const tokens = value.replace(/\b\d+\/\d+\s*W\b/gi, ' ').split(/[\s,;/]+/).filter(Boolean);
  return tokens.flatMap((t, i) => (/^[\d.]+$/.test(t) && (i > 0 || CHIP_SIZE.test(t)) ? [] : read(t)));
}

/**
 * What the design already states about a part (design D21): its primary rating
 * in the Value cell, when that reads one way, and a connector's geometry in a
 * footprint name that gives it (`PinHeader_2x02_P2.54mm_Vertical`).
 */
export function specsFromDesign(category: PartCategory, value: string, footprint: string | null): Record<string, SpecValue> {
  const out: Record<string, SpecValue> = {};
  const { primary } = REGISTRY[category];
  const readings = primary ? readingsInValue(category, value) : [];
  if (primary && readings.length && readings.every((r) => sameSpec(r, readings[0]!))) out[primary] = { ...readings[0]!, from: 'value' };
  if (category === 'connector' && footprint) {
    const grid = /_(\d+)x(\d+)(?=[-_]|$)/.exec(footprint);
    const found: Record<string, string | undefined> = {
      positions: grid ? String(Number(grid[1]) * Number(grid[2])) : undefined,
      rows: grid ? String(Number(grid[1])) : undefined,
      pitch: /_P(\d+(?:\.\d+)?mm)(?=_|$)/.exec(footprint)?.[1],
      orientation: /_(Vertical|Horizontal)(?=_|$)/.exec(footprint)?.[1],
    };
    for (const [name, text] of Object.entries(found)) {
      const r = text === undefined ? null : parseField(fieldOf(category, name)!, text);
      if (r?.ok) out[name] = { ...r.value, from: 'footprint' };
    }
  }
  return out;
}
const CHIP_SIZE = /^(0\d{3,4}|1206|1210|1806|1812|2010|2220|2512)$/;

/** Two readings of one field say the same thing, conditions included. */
export function sameSpec(a: SpecValue, b: SpecValue): boolean {
  if (a.range || b.range) return !!a.range && !!b.range && sameQuantity(a.range.min, b.range.min) && sameQuantity(a.range.max, b.range.max);
  if (a.sides || b.sides) {
    const [x, y] = [bothSides(a), bothSides(b)];
    return !!x && !!y && sameQuantity(x.plus, y.plus) && sameQuantity(x.minus, y.minus) && sameConditions(a, b);
  }
  const same = a.value !== undefined && b.value !== undefined ? sameQuantity(a.value, b.value) : a.value === b.value && a.text.toUpperCase() === b.text.toUpperCase();
  return same && sameConditions(a, b);
}

export function sameConditions(a: SpecValue, b: SpecValue): boolean {
  const x = a.conditions ?? [];
  const y = b.conditions ?? [];
  return x.length === y.length && x.every((c, i) => sameSpec(c, y[i]!));
}
