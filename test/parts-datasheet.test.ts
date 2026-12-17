import { describe, it, expect } from 'vitest';
import { checkPartData } from '../src/kicad/parts/data.js';
import { importBom } from '../src/kicad/parts/import.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { buildExport } from '../src/kicad/bom-export.js';
import { parseQuantity } from '../src/kicad/parts/units.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs: values as datasheets print them, automotive
// grades, and one part on two land patterns (designs D4, D11, D12).

type Obj = Record<string, unknown>;
const parse = (parts: Obj[], top: Obj = {}) => {
  const { manifest, findings } = parseManifest(flatJson({ version: 2, ...top, parts }));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
};
const check = (parts: Obj[], top: Obj = {}) => {
  const r = checkPartData(parse(parts, top));
  const d = (x: { detail: string }[]): string[] => x.map((f) => f.detail);
  return { errors: d(r.errors), gaps: d(r.gaps), warnings: d(r.warnings) };
};
const errors = (...parts: Obj[]): string[] => check(parts).errors;
const withAlt = (part: Obj, alt: Obj): Obj => ({ ...part, alternates: [{ manufacturer: 'Other', mpn: 'ALT', ...alt }] });

describe('one part on two footprints', () => {
  const q = (ref: string, footprint: string): Obj => ({ ref, value: 'IRF540', mpn: 'IRF540N', manufacturer: 'Infineon', footprint, verified: true, suppliers: [{ supplier: 'lcsc', partNumber: 'C2586' }] });
  const pair = [q('Q1', 'TO:Vertical'), q('Q2', 'TO:Horizontal'), q('Q3', 'TO:Vertical')];
  it('is a warning naming both, not an error', () => {
    const r = check(pair);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual(['Q1 and Q2 are one part (component "IRF540N") on two footprints, TO:Vertical and TO:Horizontal; check that it fits both']);
    expect(check([pair[0]!, pair[2]!]).warnings).toEqual([]);
    expect(check([{ ...q('Q1', ''), footprint: undefined }, pair[1]!]).warnings).toEqual([]);
  });
  it('is a line for each on the JLCPCB file and one line on a cart', () => {
    const rows = manifestRows(parse(pair));
    const opts = { boards: 1, spares: 0, includeUnverified: false };
    expect(buildExport(rows, 'jlcpcb', opts).lines.map((l) => l.refdes)).toEqual([['Q1', 'Q3'], ['Q2']]);
    expect(buildExport(rows, 'digikey', opts).lines.map((l) => [l.refdes, l.quantity])).toEqual([[['Q1', 'Q2', 'Q3'], 3]]);
  });
});

describe('automotive grades', () => {
  const part = (ref: string, category: string, ...qualifications: string[]): Obj => ({ ref, value: 'X', category, ...(qualifications.length ? { qualifications } : {}) });
  const need = (...qualifications: string[]): Obj => ({ requirements: { qualifications } });
  const gaps = (p: Obj, ...q: string[]): string[] => check([p], need(...q)).gaps.filter((g) => g.includes('"qualifications"'));
  it('a standard is asked of the parts it covers, and a better grade meets it', () => {
    const all = ['AEC-Q100-G1', 'AEC-Q101', 'AEC-Q200-G1'];
    for (const p of [part('U1', 'ic', 'AEC-Q100-G1'), part('U1', 'ic', 'AEC-Q100-G0'), part('R1', 'resistor', 'AEC-Q200-G0'), part('D1', 'diode', 'AEC-Q101')]) expect(gaps(p, ...all)).toEqual([]);
    expect(gaps(part('U1', 'ic', 'AEC-Q100-G2'), ...all)).toEqual([expect.stringContaining('no AEC-Q100-G1 in')]);
    expect(gaps(part('U1', 'ic', 'AEC-Q200-G0'), ...all)).toHaveLength(1);
    expect(gaps(part('R1', 'resistor'), ...all)).toEqual([expect.stringContaining('no AEC-Q200-G1 in')]);
    expect(gaps(part('J1', 'connector'), ...all)).toEqual([]);
    // a part of no known kind is asked for everything, never let through
    expect(gaps({ ref: 'X1', value: 'X' }, ...all)).toHaveLength(1);
  });
  it('an oscillator may carry either standard, at the grade asked', () => {
    for (const q of ['AEC-Q100-G1', 'AEC-Q200-G1']) expect(gaps(part('OSC1', 'oscillator', q), 'AEC-Q100-G1')).toEqual([]);
    expect(gaps(part('OSC1', 'oscillator', 'AEC-Q200-G2'), 'AEC-Q100-G1')).toHaveLength(1);
    expect(gaps(part('OSC1', 'oscillator', 'UL'), 'AEC-Q100-G1')).toHaveLength(1);
  });
  it('any other mark is still asked of every part, as itself', () => {
    expect(gaps(part('J1', 'connector', 'VDE'), 'UL')).toHaveLength(1);
    expect(gaps(part('J1', 'connector', 'UL'), 'UL')).toEqual([]);
  });
  it('parts another standard covers are named, not passed in silence', () => {
    const board = [part('U1', 'ic', 'AEC-Q100-G1'), part('R10', 'resistor'), part('R2', 'resistor'), part('D1', 'diode'), part('J1', 'connector')];
    expect(check(board, need('AEC-Q100-G1')).warnings).toEqual(['requirements: AEC-Q100-G1 does not cover D1, R2, R10; to ask for their automotive grade, add AEC-Q101 and one of AEC-Q200-G0 to AEC-Q200-G4']);
    expect(check(board, need('AEC-Q100-G1', 'AEC-Q101', 'AEC-Q200-G1')).warnings).toEqual([]);
    expect(check(board, need('UL')).warnings).toEqual([]);
    expect(check([board[0]!, { ref: 'R1', value: 'pad', footprint: 'x:y', noPart: true }], need('AEC-Q100-G1', 'AEC-Q101')).warnings).toEqual([]);
    expect(check([board[0]!, board[1]!], need('AEC-Q100-G1', 'AEC-Q101')).warnings).toEqual(['requirements: AEC-Q100-G1, AEC-Q101 do not cover R10; to ask for its automotive grade, add one of AEC-Q200-G0 to AEC-Q200-G4']);
    expect(check(board).warnings).toEqual([]);
  });
  it('an alternate with a better grade is as good, a worse one is not', () => {
    const r = (own: string, alt: string) => errors(withAlt(part('R1', 'resistor', own), { qualifications: [alt] }));
    expect(r('AEC-Q200-G1', 'AEC-Q200-G0')).toEqual([]);
    expect(r('AEC-Q200-G1', 'AEC-Q200-G2')).toEqual([expect.stringContaining('it lacks AEC-Q200-G1')]);
    expect(r('AEC-Q200-G1', 'AEC-Q100-G0')).toHaveLength(1);
  });
});

describe('a tolerance in the rating\'s own unit', () => {
  const cap = (value: string, tolerance: string): Obj => ({ ref: 'C1', value, specs: { capacitance: value, tolerance } });
  const alt = (own: string, other: string, specs: Obj = {}) => errors(withAlt(cap('4.7pF', own), { specs: { tolerance: other, ...specs } }));
  it('compares with a percentage, either way round', () => {
    expect(alt('±0.25pF', '±5%')).toEqual([]);
    expect(alt('±0.25pF', '±10%')).toEqual([expect.stringContaining('±10% is more than ±0.25pF')]);
    expect(alt('±5%', '±0.1pF')).toEqual([]);
    expect(alt('±5%', '+/-0.5 pF')).toHaveLength(1);
    expect(alt('±0.25pF', '±0.5pF', { capacitance: '4.7pF' })).toHaveLength(1);
  });
  it('with no rating to take it from, is unknown and no finding', () => {
    const m = parse([withAlt({ ref: 'C1', value: 'X', specs: { tolerance: '±5%' } }, { specs: { tolerance: '±0.25pF' } })]);
    const r = checkPartData(m);
    expect(r.errors).toEqual([]);
    expect(r.records[0]!.alternates[0]!.comparison).toEqual([expect.objectContaining({ field: 'tolerance', result: 'unknown' })]);
  });
  it('needs its sign, and the unit of the part', () => {
    expect(errors(cap('4.7pF', '0.25pF'))).toHaveLength(1);
    expect(errors(cap('4.7pF', '±0.25nH'))).toHaveLength(1);
    expect(errors({ ref: 'R1', value: '10k', specs: { tolerance: '±10Ω' } })).toHaveLength(1);
    expect(errors({ ref: 'L1', value: '2.2nH', specs: { inductance: '2.2nH', tolerance: '±0.3nH' } })).toEqual([]);
  });
  it('is read from a Value cell as the tolerance', () => {
    expect(importBom('| Refdes | Value | MPN |\n|---|---|---|\n| C1 | 4.7pF ±0.25pF 50V C0G | M |\n').manifest!.parts[0]!.specs).toEqual({ voltage: '50V', tolerance: '±0.25pF', dielectric: 'C0G' });
  });
});

describe('AC ratings', () => {
  it.each([['F1', 'fuse'], ['SW1', 'switch'], ['J1', 'connector']])('%s: 250Vac is voltageAc, and voltage says so', (ref, category) => {
    expect(errors({ ref, value: 'X', category, specs: { voltageAc: '250Vac' } })).toEqual([]);
    expect(errors({ ref, value: 'X', category, specs: { voltage: '250Vac' } })).toEqual([`${ref}: specs.voltage: "250Vac" is an AC rating; write it as specs.voltageAc`]);
    expect(errors({ ref, value: 'X', category, specs: { voltage: 'high' } })).toEqual([expect.stringContaining('not a voltage')]);
  });
  it('a fuse needs one of the two', () => {
    const gap = (specs: Obj) => check([{ ref: 'F1', value: 'X', specs }]).gaps.filter((g) => g.includes('voltage'));
    expect(gap({ type: 'fuse' })).toEqual([expect.stringContaining('no specs.voltage or specs.voltageAc; a fuse needs at least one')]);
    expect(gap({ type: 'fuse', voltageAc: '250Vac' })).toEqual([]);
  });
});

describe('kinds of part that state one thing or another', () => {
  const gaps = (p: Obj, word: string) => check([p]).gaps.filter((g) => g.includes(word));
  it('a polymer is a can or a chip; an aluminum is a can', () => {
    const c = (specs: Obj): Obj => ({ ref: 'C1', value: '100uF', specs });
    expect(gaps(c({ technology: 'polymer' }), 'size')).toEqual([expect.stringContaining('no specs.size or specs.case; a capacitor of technology polymer needs at least one')]);
    expect(gaps(c({ technology: 'polymer', case: '7343-19' }), 'size')).toEqual([]);
    expect(gaps(c({ technology: 'polymer', size: '8x10mm' }), 'size')).toEqual([]);
    expect(gaps(c({ technology: 'aluminum', case: '7343-19' }), 'size')).toHaveLength(1);
    expect(errors(c({ technology: 'polymer', case: '7343' }))).toHaveLength(1);
  });
  it('a 32.768 kHz tuning fork states its curve in place of a stability', () => {
    const y = (specs: Obj): Obj => ({ ref: 'Y1', value: '32.768kHz', specs: { type: 'crystal', ...specs } });
    expect(gaps(y({}), 'stability')).toEqual([expect.stringContaining('no specs.stability or specs.parabolic; a crystal of type crystal needs at least one')]);
    for (const parabolic of ['-0.034ppm/°C²', '−0.034 ppm/℃²', '0.034ppm/°C^2', '-0.034 ppm/(°C)²']) {
      expect(check([y({ parabolic })]).errors).toEqual([]);
      expect(gaps(y({ parabolic }), 'stability')).toEqual([]);
    }
    const r = (own: string, alt: string) => errors(withAlt(y({ parabolic: own }), { specs: { parabolic: alt } }));
    expect(r('-0.034ppm/°C²', '-0.030ppm/°C²')).toEqual([]);
    expect(r('-0.034ppm/°C²', '-0.040ppm/°C²')).toHaveLength(1);
    expect(errors(y({ parabolic: '+0.034ppm/°C²' }))).toHaveLength(1);
  });
});

describe('minus signs on a P-type part', () => {
  const q = (type: string | undefined, specs: Obj): Obj => ({ ref: 'Q1', value: 'X', specs: { ...(type ? { type } : {}), ...specs } });
  const P = { voltage: '-30V', current: '−4.2A', rdsOn: '45mΩ @ -4.5V', vgsTh: '-1.5V @ -250uA', vgsMax: '±20V' };
  it('read as the magnitude, so they compare with one written without', () => {
    expect(errors(q('p-mosfet', P))).toEqual([]);
    expect(errors(withAlt(q('p-mosfet', P), { specs: { voltage: '40V', rdsOn: '40mΩ @ 4.5V', vgsMax: '20V' } }))).toEqual([]);
    expect(errors(withAlt(q('p-mosfet', P), { specs: { voltage: '-20V' } }))).toEqual([expect.stringContaining('-20V is less than -30V')]);
    expect(errors(q('pnp', { hfe: '200 @ -2mA' }))).toEqual([]);
    expect(errors(q(undefined, P))).toEqual([]); // its type is the gap
  });
  it('are refused where they would mean something else', () => {
    expect(errors(q('n-mosfet', { vgsTh: '-1.5V @ 250uA' }))).toEqual([expect.stringMatching(/specs.vgsTh: "-1.5V @ 250uA" has a minus sign, which only pnp, p-mosfet, p-jfet, digital ratings carry/)]);
    expect(errors(q('n-mosfet', { rdsOn: '45mΩ @ -4.5V' }))).toHaveLength(1);
    expect(errors(withAlt(q('n-mosfet', {}), { specs: { voltage: '-30V' } }))).toHaveLength(1);
    expect(errors(q('n-mosfet', { vgsMax: '±20V' }))).toEqual([]);
    expect(errors(q('p-mosfet', { voltage: '±30V' }))).toHaveLength(1);
    expect(errors({ ref: 'C1', value: '1uF', specs: { voltage: '-25V' } })).toHaveLength(1);
  });
});

describe('ratings, grades and forms that were refused', () => {
  it('a leading zero is refused: it may be a lost decimal point', () => {
    for (const [t, u] of [['01W', 'W'], ['0805', 'Ω'], ['025V', 'V'], ['-040°C', '°C'], ['01mm', 'mm']] as const) {
      const r = parseQuantity(t, u);
      expect(!r.ok && r.reason).toMatch(/starts with a zero/);
    }
    for (const [t, u, v] of [['0.1W', 'W', 0.1], ['0R05', 'Ω', 0.05], ['0', 'Ω', 0], ['0°C', '°C', 0]] as const) expect(parseQuantity(t, u)).toMatchObject({ value: { value: v } });
  });
  it('kilowatts and kiloamps', () => {
    expect(parseQuantity('1.5kW', 'W')).toMatchObject({ value: { value: 1500 } });
    expect(parseQuantity('1.5 kA', 'A')).toMatchObject({ value: { value: 1500 } });
    for (const [t, u] of [['1.5MW', 'W'], ['1.5MA', 'A'], ['1.5k', 'A'], ['4K7', 'W']] as const) expect(parseQuantity(t, u).ok).toBe(false);
  });
  it('X6T and X7U, and what may replace them', () => {
    const c = (own: string, alt: string) => errors(withAlt({ ref: 'C1', value: '1uF', specs: { technology: 'mlcc', dielectric: own } }, { specs: { dielectric: alt } }));
    for (const [own, alt] of [['X6T', 'X6S'], ['X6T', 'X7T'], ['X7U', 'X7T'], ['X7U', 'C0G'], ['Y5V', 'X7U']]) expect(c(own!, alt!)).toEqual([]);
    for (const [own, alt] of [['X6S', 'X6T'], ['X7T', 'X7U'], ['X6T', 'X7U'], ['X7U', 'X6S'], ['X5R', 'X6T']]) expect(c(own!, alt!)).toHaveLength(1);
  });
  it('two-pole relays', () => {
    for (const form of ['2A', '2B', 'DPST-NO']) expect(errors({ ref: 'K1', value: 'X', specs: { form } })).toEqual([]);
  });
});
