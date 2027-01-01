import { describe, it, expect } from 'vitest';
import { checkPartData } from '../src/kicad/parts/data.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { manifestSchema } from '../src/kicad/parts/schema.js';
import { parseRange } from '../src/kicad/parts/units.js';
import { flatJson } from './helpers/flat-manifest.js';
import { ratingsInValue } from '../src/kicad/parts/categories.js';
import { importBom } from '../src/kicad/parts/import.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { PART_IDENTITY } from '../src/kicad/parts/manufacturers.js';
import { SUPPLIERS, buildExport, parseBom } from '../src/kicad/bom-export.js';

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

// The automated pr-review pass on #641: each case failed before its fix.
describe('the pr-review pass on #641', () => {
  const report = (parts: Obj[], components: Obj = {}) => {
    const { manifest, findings } = parseManifest(JSON.stringify({ version: 2, components, parts }));
    if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
    const r = checkPartData(manifest);
    return { errors: r.errors.map((e) => e.detail), gaps: r.gaps.map((e) => e.detail), warnings: r.warnings.map((e) => e.detail) };
  };
  const RES: Obj = { category: 'resistor', manufacturer: 'Yageo', mpn: 'RC0603FR-077KL', singleSource: 'test', suppliers: [{ supplier: 'lcsc', partNumber: 'C23234' }], specs: { type: 'general', resistance: '7k', tolerance: '±1%', power: '0.1W', composition: 'thick' } };
  const CAP: Obj = { category: 'capacitor', manufacturer: 'Samsung', mpn: 'CL10A105KB8NNNC', singleSource: 'test', suppliers: [{ supplier: 'lcsc', partNumber: 'C15849' }], specs: { technology: 'mlcc', capacitance: '1uF', voltage: '50V', tolerance: '±10%', dielectric: 'X5R' } };

  it('a comma between digits in a Value is read as nothing, never as another rating', () => {
    expect(ratingsInValue('capacitor', '0,1uF')).toEqual([]);
    expect(ratingsInValue('capacitor', '4,7µF')).toEqual([]);
    expect(ratingsInValue('resistor', '4,7k')).toEqual([]);
    expect(ratingsInValue('capacitor', '1,000uF')).toEqual([]);
    // a comma that separates two ratings still does
    expect(ratingsInValue('capacitor', '100nF,50V')).toEqual([1e-7]);
  });

  it('so a decimal comma on a part with a stated rating is an error, not a silent match', () => {
    const r = report([{ ref: 'R1', component: 'A', value: '4,7k', package: '0603' }], { A: RES });
    expect(r.errors).toEqual(['R1: value "4,7k" has a comma between digits, which can be a decimal point or a thousands separator, so its resistance cannot be read; write it without a comma, like "10k", here and on the schematic']);
    const c = report([{ ref: 'C1', component: 'A', value: '0,1uF', package: '0603' }, { ref: 'C2', component: 'A', value: '1uF', package: '0603' }], { A: CAP });
    expect(c.errors).toEqual([expect.stringMatching(/^C1: value "0,1uF" has a comma between digits/)]);
    expect(report([{ ref: 'R1', component: 'A', value: '7k', package: '0603' }], { A: RES }).errors).toEqual([]);
  });

  it('an empty or placeholder Value is missing data with advice that can be followed; a board feature is not asked', () => {
    const r = report([
      { ref: 'J1', component: 'A', value: '', footprint: 'Connector:X' },
      { ref: 'H1', value: '-', footprint: 'MountingHole:MountingHole_3.2mm_M3', noPart: true },
    ], { A: { manufacturer: 'Acme', mpn: 'ABC-1', category: 'other', singleSource: 'test', suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }] } });
    expect(r.errors).toEqual([]);
    expect(r.gaps).toEqual(['J1: no "value"; write the value drawn on the schematic, like "10k" or the part number']);
  });

  it('an imported BOM.md with empty and placeholder Values still exports what it did, with --allow-incomplete', () => {
    const md = '| Refdes | Value | Footprint | MPN | Manufacturer |\n| --- | --- | --- | --- | --- |\n| J1 |  | Connector:Foo | ABC-1 | Acme |\n| H1 | - | MountingHole:MountingHole_3.2mm_M3 | (no part) |  |\n| R1 | N/A | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo |\n';
    const r = importBom(md);
    expect(r.errors).toEqual([]);
    const data = checkPartData(r.manifest!);
    expect(data.errors).toEqual([]);
    expect(data.gaps.map((g) => g.detail)).toEqual(expect.arrayContaining([expect.stringMatching(/^J1: no "value"/), expect.stringMatching(/^R1: no "value"/)]));
    expect(data.gaps.map((g) => g.detail).filter((d) => d.startsWith('H1'))).toEqual([]);
    for (const supplier of SUPPLIERS) {
      const opts = { boards: 1, spares: 10, includeUnverified: false, identity: PART_IDENTITY };
      expect(buildExport(manifestRows(r.manifest!), supplier, opts).csv).toBe(buildExport(parseBom(md), supplier, opts).csv);
    }
  });

  it('parts import marks a part verified only when it names something to order', () => {
    const md = (mpn: string, lcsc: string) => `| Refdes | Value | Footprint | MPN | LCSC | Rationale |\n| --- | --- | --- | --- | --- | --- |\n| R1 | 10k | Resistor_SMD:R_0603_1608Metric | ${mpn} | ${lcsc} | pullup |\n`;
    const verified = (m: string) => (JSON.parse(importBom(m).json!) as { components: Record<string, Obj> }).components;
    expect(Object.values(verified(md('', '')))[0]).not.toHaveProperty('verified');
    expect(Object.values(verified(md('RC0603FR-0710KL', '')))[0]).toHaveProperty('verified', true);
    expect(Object.values(verified(md('', 'C25804')))[0]).toHaveProperty('verified', true);
  });

  it('a refdes that reads like an LCSC number does not join that part', () => {
    const md = '| Refdes | Value | Footprint | MPN | LCSC |\n| --- | --- | --- | --- | --- |\n| C1525 | 100nF | Capacitor_SMD:C_0402_1005Metric |  |  |\n| C2 | 100nF | Capacitor_SMD:C_0402_1005Metric |  | C1525 |\n';
    const r = importBom(md);
    expect(r.errors).toEqual([]);
    const m = JSON.parse(r.json!) as { components: Record<string, Obj>; parts: Obj[] };
    expect(Object.keys(m.components)).toEqual(['C1525', 'C1525#2']);
    expect(m.parts.find((p) => p.ref === 'C2')).toHaveProperty('component', 'C1525');
    expect(m.parts.find((p) => p.ref === 'C1525')).toHaveProperty('component', 'C1525#2');
    const jlc = buildExport(manifestRows(r.manifest!), 'jlcpcb', { boards: 1, spares: 10, includeUnverified: true, identity: PART_IDENTITY }).csv;
    expect(jlc).toBe('Comment,Designator,Footprint,LCSC Part #\n100nF,C2,Capacitor_SMD:C_0402_1005Metric,C1525\n');
  });

  it('a rationale that says "unverified" does not unverify a part on reading its render back', () => {
    const { manifest } = parseManifest(JSON.stringify({
      version: 2,
      components: { A: { ...RES, mpn: 'RC0603FR-0710KL', verified: true } },
      parts: [{ ref: 'R1', component: 'A', value: '10k', package: '0603', rationale: 'replaces the unverified LDO from rev A' }],
    }));
    expect(manifestRows(manifest!).map((r) => r.unverified)).toEqual([false]);
    expect(parseBom(renderManifest(manifest!)).map((r) => r.unverified)).toEqual([false]);
    // a part that is unverified still reads as one, from its MPN cell
    const { manifest: open } = parseManifest(JSON.stringify({ version: 2, components: { A: { ...RES, mpn: 'RC0603FR-0710KL' } }, parts: [{ ref: 'R1', component: 'A', value: '10k', package: '0603' }] }));
    expect(parseBom(renderManifest(open!)).map((r) => r.unverified)).toEqual([true]);
  });

  it('a range written with an en dash reads as the range', () => {
    const ends = (t: string) => {
      const r = parseRange(t, '°C');
      return r.ok ? [r.value.min, r.value.max] : r.reason;
    };
    expect(ends('-40°C–125°C')).toEqual([-40, 125]);
    expect(ends('-40–125°C')).toEqual([-40, 125]);
    expect(ends('–40°C – +125°C')).toEqual([-40, 125]);
    expect(ends('−40°C–−10°C')).toEqual([-40, -10]);
    expect(ends('–40°C')).toMatch(/is not a range/);
  });

  it('parts import fills a maker or LCSC number one row of an MPN leaves blank, names it, and orders the same', () => {
    const md = '| Refdes | Value | Footprint | MPN | Manufacturer | LCSC |\n| --- | --- | --- | --- | --- | --- |\n| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C25804 |\n| R2 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL |  |  |\n';
    const r = importBom(md);
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual(expect.arrayContaining([
      'R2: manufacturer Yageo is taken from R1, the same part',
      'R2: LCSC number C25804 is taken from R1, the same part, so the JLCPCB file now gives it',
    ]));
    const opts = { boards: 1, spares: 10, includeUnverified: false, identity: PART_IDENTITY };
    expect(buildExport(manifestRows(r.manifest!), 'jlcpcb', opts).csv).toBe('Comment,Designator,Footprint,LCSC Part #\n10k,"R1,R2",Resistor_SMD:R_0603_1608Metric,C25804\n');
    expect(buildExport(manifestRows(r.manifest!), 'digikey', opts).csv).toBe(buildExport(parseBom(md), 'digikey', opts).csv);
  });

  it('a manifest with an empty component id, or components that are not an object, is refused by name', () => {
    const shape = (raw: Obj) => parseManifest(JSON.stringify({ version: 2, ...raw })).findings.map((f) => f.detail);
    expect(shape({ components: { A: RES }, parts: [{ ref: 'R1', component: '', value: '7k' }] })).toEqual(['R1: "component" must be the id of an entry in "components", got ""']);
    expect(shape({ components: [], parts: [{ ref: 'R1', value: '7k' }] })).toEqual(['"components" must be an object of id → part, like {"RC0603FR-0710KL": {"category": "resistor", …}}']);
  });
});
