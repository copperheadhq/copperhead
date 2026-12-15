/**
 * The part-category registry (change add-structured-part-specs, design D2):
 * one table says, for every category, which refdes prefixes it goes by and
 * which spec fields it requires or allows, each with a kind that says how its
 * value is read. Validation, rendering, export and import all iterate this
 * table; no category has a code path of its own, so a rule that holds for a
 * capacitor holds for a resistor because it is the same rule.
 */

import { parsePercent, parsePpm, parseQuantity, type Parsed, type Unit } from './units.js';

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
  'fuse',
  'battery',
  'mechanical',
  'other',
] as const;

export type PartCategory = (typeof CATEGORIES)[number];

export function isCategory(s: string): s is PartCategory {
  return (CATEGORIES as readonly string[]).includes(s);
}

export type FieldKind =
  | { kind: 'quantity'; unit: Unit }
  | { kind: 'percent' }
  | { kind: 'ppm' }
  | { kind: 'enum'; values: Record<string, string> }
  | { kind: 'text' };

export interface FieldSpec {
  /** The key under an entry's `specs`. */
  name: string;
  /** How a reader should call it in a message ("rated voltage"). */
  label: string;
  type: FieldKind;
}

/** A parsed spec value: the canonical text and, for a number, its value in base units. */
export interface SpecValue {
  /** As written in the manifest. */
  raw: string;
  /** Canonical spelling for an enum (`NP0` → `C0G`); the raw text otherwise. */
  text: string;
  /** Base-unit number for a quantity, percent or ppm; absent for an enum or text. */
  value?: number;
}

const q = (unit: Unit): FieldKind => ({ kind: 'quantity', unit });
const PERCENT: FieldKind = { kind: 'percent' };
const PPM: FieldKind = { kind: 'ppm' };
const TEXT: FieldKind = { kind: 'text' };

/**
 * Enum aliases, keyed by the alias folded to lowercase alphanumerics. The
 * letter-O spellings (COG, NPO) are what most BOMs type; they name the same
 * class as C0G, and a reader that refused them would only teach people to
 * delete the field.
 */
const DIELECTRIC: Record<string, string> = {
  c0g: 'C0G', cog: 'C0G', np0: 'C0G', npo: 'C0G',
  x5r: 'X5R', x6s: 'X6S', x7r: 'X7R', x7s: 'X7S', x7t: 'X7T', x8r: 'X8R', y5v: 'Y5V', z5u: 'Z5U',
  aluminum: 'aluminum', aluminium: 'aluminum', aluminumelectrolytic: 'aluminum', electrolytic: 'aluminum',
  tantalum: 'tantalum', polymer: 'polymer', film: 'film', mica: 'mica',
};

const DIODE_TYPE: Record<string, string> = {
  rectifier: 'rectifier', schottky: 'schottky', zener: 'zener', tvs: 'tvs', esd: 'tvs', switching: 'switching', smallsignal: 'switching',
};

const TRANSISTOR_TYPE: Record<string, string> = {
  npn: 'npn', pnp: 'pnp',
  nmos: 'n-mosfet', nmosfet: 'n-mosfet', nchannel: 'n-mosfet', nch: 'n-mosfet', nfet: 'n-mosfet',
  pmos: 'p-mosfet', pmosfet: 'p-mosfet', pchannel: 'p-mosfet', pch: 'p-mosfet', pfet: 'p-mosfet',
  njfet: 'n-jfet', pjfet: 'p-jfet', igbt: 'igbt',
};

const f = (name: string, label: string, type: FieldKind): FieldSpec => ({ name, label, type });

export interface CategorySpec {
  /** Refdes prefixes that imply this category when the entry names none. */
  infer: readonly string[];
  required: readonly FieldSpec[];
  optional: readonly FieldSpec[];
  /**
   * The spec field the entry's `value` states, when the value is a plain
   * rating (`10uF`, `4K7`): the two must agree, or the sheet and the order
   * name different parts.
   */
  primary?: string;
}

export const REGISTRY: Record<PartCategory, CategorySpec> = {
  capacitor: {
    infer: ['C'],
    required: [
      f('capacitance', 'capacitance', q('F')),
      f('voltage', 'rated voltage', q('V')),
      f('tolerance', 'tolerance', PERCENT),
      f('dielectric', 'dielectric', { kind: 'enum', values: DIELECTRIC }),
    ],
    optional: [f('esr', 'ESR', q('Ω'))],
    primary: 'capacitance',
  },
  resistor: {
    infer: ['R', 'RN'],
    required: [f('resistance', 'resistance', q('Ω')), f('tolerance', 'tolerance', PERCENT), f('power', 'rated power', q('W'))],
    optional: [f('tempco', 'temperature coefficient', PPM), f('voltage', 'rated voltage', q('V'))],
    primary: 'resistance',
  },
  inductor: {
    infer: ['L'],
    required: [f('inductance', 'inductance', q('H')), f('current', 'rated current', q('A'))],
    optional: [f('saturationCurrent', 'saturation current', q('A')), f('dcr', 'DC resistance', q('Ω')), f('tolerance', 'tolerance', PERCENT)],
    primary: 'inductance',
  },
  ferrite: {
    infer: ['FB'],
    required: [f('impedance', 'impedance', q('Ω')), f('frequency', 'impedance test frequency', q('Hz')), f('current', 'rated current', q('A'))],
    optional: [f('dcr', 'DC resistance', q('Ω'))],
  },
  diode: {
    infer: ['D'],
    required: [f('type', 'diode type', { kind: 'enum', values: DIODE_TYPE }), f('voltage', 'reverse/working voltage', q('V')), f('current', 'rated current', q('A'))],
    optional: [f('forwardVoltage', 'forward voltage', q('V'))],
  },
  led: {
    infer: ['LED'],
    required: [f('color', 'color', TEXT), f('forwardVoltage', 'forward voltage', q('V')), f('current', 'rated current', q('A'))],
    optional: [],
  },
  transistor: {
    infer: ['Q'],
    required: [f('type', 'transistor type', { kind: 'enum', values: TRANSISTOR_TYPE }), f('voltage', 'Vce/Vds rating', q('V')), f('current', 'Ic/Id rating', q('A'))],
    optional: [f('power', 'rated power', q('W')), f('rdsOn', 'on-resistance', q('Ω'))],
  },
  ic: { infer: ['U', 'IC'], required: [], optional: [] },
  crystal: {
    infer: ['Y'],
    required: [f('frequency', 'frequency', q('Hz')), f('loadCapacitance', 'load capacitance', q('F')), f('tolerance', 'frequency tolerance', PPM)],
    optional: [f('stability', 'frequency stability', PPM), f('esr', 'ESR', q('Ω'))],
    primary: 'frequency',
  },
  oscillator: {
    infer: ['OSC'],
    required: [f('frequency', 'frequency', q('Hz')), f('voltage', 'supply voltage', q('V'))],
    optional: [f('tolerance', 'frequency tolerance', PPM)],
    primary: 'frequency',
  },
  connector: { infer: ['J', 'P', 'CN', 'CON', 'USB'], required: [], optional: [f('current', 'rated current', q('A')), f('voltage', 'rated voltage', q('V'))] },
  switch: { infer: ['SW', 'S', 'BTN'], required: [], optional: [f('current', 'rated current', q('A')), f('voltage', 'rated voltage', q('V'))] },
  fuse: { infer: ['F'], required: [f('current', 'rated current', q('A')), f('voltage', 'rated voltage', q('V'))], optional: [] },
  battery: { infer: ['BT', 'BAT'], required: [f('voltage', 'nominal voltage', q('V'))], optional: [f('capacity', 'capacity', TEXT)] },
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
 * is nothing to contradict, and `other` fits every prefix: a thermistor drawn
 * as R7 is not a resistor, and the registry should not force it to be one.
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

/** Every field the category knows, required first. */
export function fieldsOf(category: PartCategory): readonly FieldSpec[] {
  return [...REGISTRY[category].required, ...REGISTRY[category].optional];
}

export function fieldOf(category: PartCategory, name: string): FieldSpec | undefined {
  return fieldsOf(category).find((x) => x.name === name);
}

const foldEnum = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Read one spec value by its field's kind. The only place a spec value is interpreted. */
export function parseField(field: FieldSpec, raw: string): Parsed<SpecValue> {
  const text = raw.trim();
  if (!text) return { ok: false, reason: `${field.label} is empty` };
  const t = field.type;
  switch (t.kind) {
    case 'quantity': {
      const r = parseQuantity(text, t.unit);
      return r.ok ? { ok: true, value: { raw, text, value: r.value.value } } : r;
    }
    case 'percent': {
      const r = parsePercent(text);
      return r.ok ? { ok: true, value: { raw, text, value: r.value } } : r;
    }
    case 'ppm': {
      const r = parsePpm(text);
      return r.ok ? { ok: true, value: { raw, text, value: r.value } } : r;
    }
    case 'enum': {
      const canon = t.values[foldEnum(text)];
      if (canon) return { ok: true, value: { raw, text: canon } };
      const allowed = [...new Set(Object.values(t.values))].join(', ');
      return { ok: false, reason: `"${text}" is not a known ${field.label}; use one of ${allowed}` };
    }
    case 'text':
      return { ok: true, value: { raw, text } };
  }
}
