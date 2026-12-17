import { describe, it, expect } from 'vitest';
import { checkPartData } from '../src/kicad/parts/data.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { manifestSchema } from '../src/kicad/parts/schema.js';
import { parseRange } from '../src/kicad/parts/units.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs: what the review of the pull request found.

type Obj = Record<string, unknown>;
const read = (parts: Obj[]) => parseManifest(flatJson({ version: 2, parts }));
const errors = (...parts: Obj[]): string[] => checkPartData(read(parts).manifest!).errors.map((e) => e.detail);
const part = (ref: string, specs: Obj, alternate: Obj, extra: Obj = {}): Obj => ({ ref, value: 'X', specs, alternates: [{ manufacturer: 'TDK', mpn: 'ALT1', ...alternate }], ...extra });

it('a range borrows the second end\'s unit, never its digits', () => {
  const ends = (t: string) => {
    const r = parseRange(t, 'V');
    return r.ok ? [r.value.min, r.value.max] : r.reason;
  };
  expect(ends('1..3V3')).toEqual([1, 3.3]);
  expect(ends('1.8..3V3')).toEqual([1.8, 3.3]);
  expect(ends('1..1k5V')).toEqual([1000, 1500]);
  expect(ends('1V..3V3')).toEqual([1, 3.3]);
  expect(ends('500..900mV')).toEqual([0.5, 0.9]);
  expect(ends('1.8 to 3.6 V')).toEqual([1.8, 3.6]);
});

describe('one alternate has one set of ratings, wherever it is named', () => {
  it('two entries that rate it differently are an error naming both', () => {
    const c = (ref: string, v: string, extra: Obj = {}) => part(ref, { voltage: '16V' }, { specs: { voltage: v } }, extra);
    const want = ['C1 (alternate TDK ALT1) and C2 (alternate TDK ALT1) describe one part but disagree on specs.voltage: 25V and 50V'];
    expect(errors(c('C2', '50V', { mpn: 'N' }), c('C1', '25V', { mpn: 'M' }))).toEqual(want);
    expect(errors(c('C1', '25V', { mpn: 'M' }), c('C2', '50V', { mpn: 'N' }))).toEqual(want);
    expect(errors(c('C1', '25V'), c('C2', '50V'), c('C3', '50V'))).toEqual(want); // once, not per pair
    expect(errors(c('C1', '25V'), c('C2', '25 V'))).toEqual([]);
    expect(errors(c('C1', '25V'), part('C2', { voltage: '16V' }, { mpn: 'ALT2', specs: { voltage: '50V' } }))).toEqual([]);
  });
  it('so is an alternate that another entry uses as its part', () => {
    const used = (voltage: string): Obj => ({ ref: 'C9', value: 'X', manufacturer: 'TDK Corporation', mpn: 'alt1', specs: { voltage } });
    const c1 = part('C1', { voltage: '16V' }, { specs: { voltage: '50V' } });
    expect(errors(c1, used('25V'))).toEqual(['C1 (alternate TDK ALT1) and C9 (TDK Corporation alt1) describe one part but disagree on specs.voltage: 50V and 25V']);
    expect(errors(c1, used('50V'))).toEqual([]);
  });
  it('a temperature range counts, a field one leaves out does not', () => {
    const c = (ref: string, tempRange?: string) => part(ref, {}, tempRange ? { tempRange } : {});
    expect(errors(c('C1', '-40°C..85°C'), c('C2', '-55°C..125°C'))).toEqual([expect.stringContaining('disagree on tempRange')]);
    expect(errors(c('C1', '-40°C..85°C'), c('C2'))).toEqual([]);
  });
  it('ratings under other conditions, or a tolerance with no rating to take it from, do not contradict', () => {
    const q = (ref: string, rdsOn: string) => part(ref, {}, { specs: { rdsOn } });
    expect(errors(q('Q1', '45mΩ @ 4.5V'), q('Q2', '30mΩ @ 10V'))).toEqual([]);
    expect(errors(q('Q1', '45mΩ @ 4.5V'), q('Q2', '30mΩ @ 4.5V'))).toHaveLength(1);
    const t = (ref: string, tolerance: string) => part(ref, {}, { specs: { tolerance } });
    expect(errors(t('C1', '±0.25pF'), t('C2', '±5%'))).toEqual([]);
  });
  it('an alternate that is the part itself is that one error', () => {
    expect(errors({ ...part('C1', { voltage: '16V' }, { specs: { voltage: '25V' } }), manufacturer: 'TDK', mpn: 'ALT1' })).toEqual([expect.stringContaining('is the part itself')]);
  });
});

it('an alternate\'s values must fit the kind of part, even where the part states none', () => {
  const cap = (technology: string | undefined, specs: Obj) => errors(part('C1', technology ? { technology } : {}, { specs }));
  expect(cap('tantalum', { case: '1206' })).toEqual([expect.stringMatching(/^C1: alternate TDK ALT1: specs.case: "1206" is not a case of technology tantalum; write it like 3528-21/)]);
  expect(cap('tantalum', { case: '3528-21' })).toEqual([]);
  expect(cap('mlcc', { dielectric: 'PP' })).toEqual([expect.stringContaining('PP is not a dielectric of technology mlcc')]);
  expect(cap(undefined, { technology: 'tantalum', case: '1206' })).toHaveLength(1); // its own kind, when the part states none
});

describe('a misspelled key inside a supplier or lifecycle is named, not dropped', () => {
  const shape = (extra: Obj): string[] => read([{ ref: 'C1', value: '1uF', ...extra }]).findings.map((f) => f.detail);
  it('by the parser', () => {
    expect(shape({ suppliers: [{ supplier: 'lcsc', partNumber: 'C1', packagin: 'reel' }] })).toEqual([expect.stringContaining('suppliers[0]."packagin" is not a known field')]);
    expect(shape({ lifecycle: { status: 'active', asof: '2026-01-01' } })).toEqual([expect.stringContaining('lifecycle."asof" is not a known field')]);
    expect(shape({ suppliers: [{ supplier: 'lcsc', partNumber: 'C1', packaging: 'reel' }], lifecycle: { status: 'active', asOf: '2026-01-01', source: 'x' } })).toEqual([]);
  });
  it('and by the schema', () => {
    const props = ((manifestSchema().$defs as Obj).component as { properties: Record<string, { items?: Obj; additionalProperties?: unknown }> }).properties;
    expect(props.suppliers!.items!.additionalProperties).toBe(false);
    expect(props.lifecycle!.additionalProperties).toBe(false);
  });
});
