/**
 * How pages name a field (add-part-verification D21 step 7): a versioned,
 * per-category list of labels. A quote proves a field only when it carries
 * one of its labels, and the page-wide one-value rule (step 8) looks for the
 * same labels. Data, not code: the whole table goes into the policy digest
 * (D8), so a changed label recomputes old records visibly.
 *
 * A field is either labelled here or listed in NOT_ON_WEB with the reason; a
 * test holds every required field of every category to that. The list grows
 * from the field trial (task 8.11); a field is never guessed at.
 *
 * Labels are matched case-insensitively on whole words. A short symbol
 * (`Vf`, `Vz`) is only used where the category gives it one meaning, and
 * never one that is also a common word (`if`, `id`, `ic` are left out).
 */
import { canonicalSha256 } from '../../kicad/parts/canonical.js';
import type { PartCategory } from '../../kicad/parts/categories.js';
import { HTML_TEXT, PLAIN_TEXT } from './extract.js';

export const WEB_LABELS_VERSION = 2;

/** The rules rows.ts finds a part's rows by; bumped when they change, so old records are recomputed visibly (D8). */
export const SPEC_ROWS = { name: 'spec-rows', version: 1 } as const;

type FieldLabels = Readonly<Record<string, readonly string[]>>;

const TOLERANCE = ['tolerance'];
const DCR = ['dcr', 'dc resistance', 'resistance - dc', 'dc resistance (dcr)', 'rdc'];
const RATED_V = ['rated voltage', 'voltage rating', 'voltage - rated', 'rated dc voltage', 'working voltage', 'wvdc', 'voltage (dc)', 'dc voltage rating'];
const FREQUENCY = ['frequency', 'nominal frequency'];

export const WEB_LABELS: Readonly<Partial<Record<PartCategory, FieldLabels>>> = {
  capacitor: {
    capacitance: ['capacitance', 'nominal capacitance'],
    voltage: RATED_V,
    tolerance: TOLERANCE,
    dielectric: ['dielectric', 'temperature coefficient', 'temperature characteristic', 'tc code', 'dielectric material'],
    ripple: ['ripple current', 'rated ripple current', 'ripple current @ high frequency'],
    lifetime: ['lifetime', 'lifetime @ temp', 'life time', 'endurance', 'load life'],
    esr: ['esr', 'esr (equivalent series resistance)', 'equivalent series resistance'],
    polarization: ['polarization', 'polarity'],
  },
  resistor: {
    resistance: ['resistance', 'resistance value', 'nominal resistance'],
    tolerance: TOLERANCE,
    power: ['power rating', 'rated power', 'power (watts)', 'power(watts)', 'power'],
    // `type` is how LCSC heads it; only a film, wirewound or like word is read as its value
    composition: ['composition', 'technology', 'resistor type', 'type'],
    tempco: ['temperature coefficient', 'tcr'],
    terminals: ['number of terminals', 'terminals'],
    elements: ['number of resistors', 'number of elements', 'resistor count'],
  },
  inductor: {
    inductance: ['inductance', 'nominal inductance'],
    current: ['rated current', 'current rating', 'current - rated', 'irms', 'rms current', 'heat rating current'],
    isat: ['saturation current', 'current - saturation', 'isat', 'current - saturation (isat)'],
    dcr: DCR,
    shielding: ['shielding'],
    srf: ['self resonant frequency', 'self-resonant frequency', 'frequency - self resonant', 'srf'],
    q: ['q', 'q factor', 'q @ freq'],
    impedance: ['impedance', 'common mode impedance'],
    lines: ['number of lines', 'lines'],
  },
  ferrite: {
    impedance: ['impedance', 'impedance @ frequency'],
    current: ['rated current', 'current rating', 'current rating (max)'],
    dcr: DCR,
  },
  diode: {
    voltage: ['reverse voltage', 'voltage - dc reverse', 'voltage - dc reverse (vr) (max)', 'vrrm', 'repetitive peak reverse voltage', 'reverse standoff voltage', 'working voltage', 'vrwm'],
    current: ['forward current', 'average rectified current', 'current - average rectified', 'current - average rectified (io)', 'if(av)', 'io', 'peak pulse current', 'ipp'],
    forwardVoltage: ['forward voltage', 'voltage - forward', 'voltage - forward (vf) (max) @ if', 'vf'],
    leakage: ['reverse leakage', 'reverse leakage current', 'current - reverse leakage', 'current - reverse leakage @ vr', 'leakage current'],
    zenerVoltage: ['zener voltage', 'voltage - zener', 'voltage - zener (nom) (vz)', 'vz'],
    tolerance: TOLERANCE,
    power: ['power dissipation', 'power - max', 'power rating'],
    standoff: ['standoff voltage', 'stand-off voltage', 'reverse standoff voltage', 'voltage - reverse standoff', 'voltage - reverse standoff (typ)', 'vrwm'],
    breakdown: ['breakdown voltage', 'voltage - breakdown', 'voltage - breakdown (min)', 'v(br)', 'vbr'],
    clamp: ['clamping voltage', 'voltage - clamping', 'voltage - clamping (max) @ ipp', 'max clamping voltage', 'vc'],
    peakPower: ['peak pulse power', 'power - peak pulse', 'ppp', 'peak power dissipation'],
    polarity: ['polarity', 'unidirectional channels', 'bidirectional channels', 'direction'],
    trr: ['reverse recovery time', 'reverse recovery time (trr)', 'trr'],
  },
  led: {
    forwardVoltage: ['forward voltage', 'voltage - forward', 'voltage - forward (vf) (typ)', 'vf'],
    current: ['forward current', 'current - test', 'current rating'],
    wavelength: ['dominant wavelength', 'peak wavelength', 'wavelength - dominant', 'wavelength - peak', 'wavelength'],
    cct: ['color temperature', 'cct', 'cct (k)'],
  },
  transistor: {
    voltage: ['drain-source voltage', 'drain to source voltage', 'drain to source voltage (vdss)', 'vds', 'vdss', 'collector-emitter voltage', 'collector emitter voltage', 'voltage - collector emitter breakdown (max)', 'vceo', 'vce'],
    current: ['continuous drain current', 'drain current', 'current - continuous drain (id) @ 25°c', 'current - collector (ic) (max)', 'collector current'],
    rdsOn: ['rds(on)', 'rds on', 'on-resistance', 'on resistance', 'drain-source on-resistance', 'rds on (max) @ id, vgs'],
    vgsTh: ['gate threshold voltage', 'vgs(th)', 'vgs(th) (max) @ id', 'threshold voltage'],
    hfe: ['hfe', 'dc current gain', 'dc current gain (hfe) (min) @ ic, vce'],
  },
  crystal: {
    frequency: FREQUENCY,
    loadCapacitance: ['load capacitance', 'cl'],
    tolerance: ['frequency tolerance', 'tolerance'],
    esr: ['esr', 'esr (equivalent series resistance)', 'equivalent series resistance'],
    stability: ['frequency stability', 'stability'],
  },
  oscillator: {
    frequency: FREQUENCY,
    stability: ['frequency stability', 'stability'],
    current: ['supply current', 'current - supply', 'current - supply (max)'],
  },
  connector: {
    positions: ['number of positions', 'positions', 'number of contacts', 'pin count'],
    rows: ['number of rows', 'rows'],
    pitch: ['pitch', 'pitch - mating', 'contact pitch'],
  },
  fuse: {
    current: ['current rating', 'rated current', 'current rating (amps)'],
    voltage: ['voltage rating', 'rated voltage', 'voltage rating - dc'],
    breakingCapacity: ['breaking capacity', 'breaking capacity @ rated voltage', 'interrupting rating'],
    holdCurrent: ['hold current', 'current - hold (ih) (max)', 'ihold'],
    tripCurrent: ['trip current', 'current - trip (it)', 'itrip'],
  },
  thermistor: {
    resistance: ['resistance @ 25°c', 'resistance in ohms @ 25°c', 'resistance', 'r25'],
    tolerance: ['resistance tolerance', 'tolerance'],
    bValue: ['b value', 'b-value', 'b constant', 'b25/50', 'b0/50'],
  },
  varistor: {
    acVoltage: ['maximum ac voltage', 'max ac volts', 'voltage - ac', 'vac'],
    varistorVoltage: ['varistor voltage', 'varistor voltage (typ)', 'varistor voltage (min)'],
    surgeCurrent: ['surge current', 'current - surge', 'peak current'],
    energy: ['energy', 'energy absorption', 'energy rating'],
  },
  optocoupler: {
    channels: ['number of channels', 'channels'],
    ctr: ['current transfer ratio', 'current transfer ratio (min)', 'ctr'],
    isolation: ['isolation voltage', 'voltage - isolation'],
  },
  buzzer: {
    voltage: ['rated voltage', 'voltage - rated', 'operating voltage'],
    frequency: ['resonant frequency', 'frequency', 'oscillation frequency'],
  },
  battery: {
    voltage: ['nominal voltage', 'voltage - rated', 'voltage'],
  },
};

const BY_KIND = 'a page names the kind of part in prose or a heading, not under a label a quote can carry';
const NO_QUOTE = 'stated in a pin table or a drawing, not in one sentence a quote can carry';
const LATER = 'no label yet; added from the field trial (add-part-verification task 8.11)';

/** Required fields the web check does not read, and why. A field here is `not-checkable`, never a pass. */
export const NOT_ON_WEB: Readonly<Partial<Record<PartCategory, Readonly<Record<string, string>>>>> = {
  capacitor: { technology: BY_KIND, size: 'a can size is a drawing dimension, not one labelled value', cathode: LATER, case: 'compared as package through the footprint (D6), not as a spec' },
  resistor: { type: BY_KIND, circuit: LATER },
  inductor: { type: BY_KIND, windings: LATER, turnsRatio: LATER },
  diode: { type: BY_KIND },
  led: { color: BY_KIND, topology: BY_KIND },
  transistor: { type: BY_KIND, pinMap: NO_QUOTE, r1: LATER, r2: LATER },
  crystal: { type: BY_KIND, mode: LATER, builtInCaps: LATER, parabolic: LATER },
  oscillator: { type: BY_KIND, supplyRange: 'a range is printed as two numbers, which the one-value rule refuses', output: LATER, pin1: NO_QUOTE, pullRange: LATER },
  connector: { series: BY_KIND, orientation: BY_KIND },
  switch: { type: BY_KIND, force: LATER, height: LATER, positions: LATER, form: LATER },
  relay: { coilVoltage: LATER, form: LATER, contactRatingAc: LATER, contactRatingDc: LATER },
  fuse: { type: BY_KIND, speed: LATER, voltageAc: LATER },
  thermistor: { type: BY_KIND },
  optocoupler: { output: BY_KIND },
  buzzer: { type: BY_KIND, drive: BY_KIND },
  battery: { chemistry: BY_KIND, size: BY_KIND },
};

/** Labels a quote of a chip passive's package carries (D6, D21). */
export const PACKAGE_LABELS: readonly string[] = ['package / case', 'package', 'case', 'case code', 'size code', 'case size', 'size'];

/** Labels that name the maker on a page; used only to report where a maker was read. */
export const MANUFACTURER_LABELS: readonly string[] = ['manufacturer', 'mfr', 'brand', 'maker'];

/**
 * Unit spellings pages use that the manifest's parser does not, mapped to the
 * one it reads. Applied only to a value lexeme found in a quote, after its
 * number. Case matters where it carries meaning (mΩ is not MΩ).
 */
export const UNIT_SPELLINGS: readonly (readonly [string, string])[] = [
  ['VDC', 'V'], ['Vdc', 'V'], ['V DC', 'V'], ['VDCW', 'V'], ['kVDC', 'kV'],
  ['Ohms', 'ohm'], ['ohms', 'ohm'], ['Ohm', 'ohm'], ['kOhms', 'kohm'], ['kohms', 'kohm'], ['kOhm', 'kohm'], ['mOhms', 'mohm'], ['mOhm', 'mohm'], ['MOhms', 'Mohm'], ['MOhm', 'Mohm'],
  ['Amps', 'A'], ['amps', 'A'], ['mAmps', 'mA'], ['Watts', 'W'], ['watts', 'W'], ['mWatts', 'mW'],
  ['Hrs', 'h'], ['hrs', 'h'], ['Hours', 'h'], ['hours', 'h'],
];

/** A field's labels for a category, or null when the web check does not read it. */
export function labelsFor(category: PartCategory, field: string): readonly string[] | null {
  return WEB_LABELS[category]?.[field] ?? null;
}

/** Why a field is not checked on the web for a category, or null when it is labelled. */
export function notOnWebReason(category: PartCategory, field: string): string | null {
  if (labelsFor(category, field)) return null;
  return NOT_ON_WEB[category]?.[field] ?? 'no label for this field';
}

/** Everything about the web check that decides a verdict, as plain data for the policy digest (D8). */
export function webPolicy(): unknown {
  return {
    labelsVersion: WEB_LABELS_VERSION,
    extractors: [HTML_TEXT, PLAIN_TEXT],
    rows: SPEC_ROWS,
    labels: WEB_LABELS,
    notOnWeb: NOT_ON_WEB,
    packageLabels: PACKAGE_LABELS,
    unitSpellings: UNIT_SPELLINGS,
  };
}

/** SHA-256 of the RFC 8785 form of webPolicy(): one input of the policy digest. */
export const webPolicyDigest = (): string => canonicalSha256(webPolicy());
