import { describe, it, expect } from 'vitest';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs: the version 2 manifest. Shape (JSON types) is
// parsed; meaning (categories, suppliers, specs, completeness) is judged by
// checkPartData. And a version 1 manifest must be untouched by all of it.

function parse(obj: unknown): PartsManifest {
  const { manifest, findings } = parseManifest(flatJson(obj));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
}
const shapeOf = (obj: unknown): string[] => parseManifest(flatJson(obj)).findings.map((f) => f.detail);

/** A complete version 2 capacitor: the baseline every test below perturbs one field of. */
const CAP = {
  ref: 'C1',
  value: '10uF',
  category: 'capacitor',
  manufacturer: 'Samsung',
  mpn: 'CL21A106KAYNNNE',
  package: '0805',
  suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }],
  alternates: [{ manufacturer: 'Murata', mpn: 'GRM21BR61E106KA73L' }],
  specs: { technology: 'mlcc', capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X5R' },
  verified: true,
};
const v2 = (...parts: Record<string, unknown>[]): PartsManifest => parse({ version: 2, parts });
const errorsOf = (...parts: Record<string, unknown>[]): string[] => checkPartData(v2(...parts)).errors.map((e) => e.detail);
const gapsOf = (...parts: Record<string, unknown>[]): string[] => checkPartData(v2(...parts)).gaps.map((e) => e.detail);

describe('version 1 compatibility', () => {
  const V1 = {
    version: 1,
    parts: [
      { ref: 'R1', value: '10k', package: '0603', group: 'MCU', mpn: 'RC0603FR-0710KL', verified: true },
      { ref: 'U1', value: 'MCU8', libId: 'L:MCU8', footprint: 'Package_SO:SOIC-8', mpn: 'MCU8-SOIC', group: 'MCU' },
    ],
  };
  // the same manifest with every version 2 field filled with junk: a version 1 file must ignore them
  const V1_WITH_V2_KEYS = {
    version: 1,
    parts: V1.parts.map((p) => ({ ...p, category: 42, specs: 'nope', suppliers: { bad: true }, alternates: 'x', manufactuer: 'typo' })),
  };

  it('parses a version 1 manifest with version 2 keys exactly as one without them', () => {
    expect(parse(V1_WITH_V2_KEYS)).toEqual(parse(V1));
    expect(parse(V1).version).toBe(1);
  });

  it('renders a version 1 manifest byte-for-byte as before (no new columns)', () => {
    const md = renderManifest(parse(V1));
    expect(md).toContain('| Refdes | Value | Footprint | MPN | Rationale | Symbol |\n');
    expect(md).not.toContain('Manufacturer');
    expect(renderManifest(parse(V1_WITH_V2_KEYS))).toBe(md);
  });

  it('reports no structured findings and infers nothing for a version 1 manifest', () => {
    const report = checkPartData(parse(V1));
    expect(report.errors).toEqual([]);
    expect(report.gaps).toEqual([]);
    expect(report.records.every((r) => r.category === null)).toBe(true);
  });

  it('gives version 1 export rows identical to parsing its render', async () => {
    const { parseBom } = await import('../src/kicad/bom-export.js');
    const m = parse(V1);
    expect(manifestRows(m)).toEqual(parseBom(renderManifest(m)));
  });

  it('refuses an unknown version, naming both supported ones', () => {
    expect(shapeOf({ version: 3, parts: [] })[0]).toMatch(/unsupported manifest version 3; this validator supports version 1 or 2/);
    expect(shapeOf({ version: '2', parts: [] })[0]).toMatch(/unsupported manifest version "2"/);
  });
});

describe('version 2 shape (JSON types only)', () => {
  it('accepts the complete baseline', () => {
    expect(errorsOf(CAP)).toEqual([]);
    expect(gapsOf(CAP)).toEqual([]);
  });

  it.each([
    [{ category: 3 }, /"category" must be a string/],
    [{ manufacturer: ['x'] }, /"manufacturer" must be a string/],
    [{ singleSource: true }, /"singleSource" must be a string/],
    [{ specs: ['25V'] }, /"specs" must be an object/],
    [{ specs: { voltage: 25 } }, /"specs.voltage" must be a string with its unit/],
    [{ alternates: { manufacturer: 'x' } }, /"alternates" must be an array/],
    [{ alternates: [{ manufacturer: 'Murata' }] }, /alternates\[0\] needs a non-empty "manufacturer" and "mpn"/],
    [{ alternates: [{ manufacturer: ' ', mpn: 'X' }] }, /alternates\[0\] needs/],
    [{ suppliers: [{ supplier: 'lcsc' }] }, /suppliers\[0\] needs a non-empty "supplier"/],
    [{ suppliers: 'C15850' }, /"suppliers" must be an array/],
  ])('refuses %j as a shape finding', (patch, re) => {
    const findings = shapeOf({ version: 2, parts: [{ ...CAP, ...patch }] });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(re);
  });

  it('trims and lowercases the category and supplier id', () => {
    const m = v2({ ...CAP, category: '  Capacitor ', suppliers: [{ supplier: ' LCSC ', partNumber: ' C15850 ' }] });
    expect(m.parts[0]!.category).toBe('capacitor');
    expect(m.parts[0]!.suppliers).toEqual([{ supplier: 'lcsc', partNumber: 'C15850' }]);
  });
});

describe('version 2 part data errors (wrong data)', () => {
  it('names an unknown field, with a suggestion for a typo', () => {
    const errs = errorsOf({ ...CAP, manufactuer: 'Samsung' });
    expect(errs).toEqual([expect.stringMatching(/unknown field "manufactuer" \(did you mean "manufacturer"\?\)/)]);
  });

  it('refuses an unknown category, and one the prefix contradicts', () => {
    expect(errorsOf({ ...CAP, category: 'capacitr' })).toEqual([expect.stringMatching(/unknown category "capacitr" \(did you mean "capacitor"\?\)/)]);
    expect(errorsOf({ ...CAP, category: 'resistor', specs: {} })).toEqual([expect.stringMatching(/category "resistor" does not fit refdes prefix C/)]);
  });

  it('refuses specs with no category to read them by', () => {
    expect(errorsOf({ ref: 'ZZ1', value: 'X', specs: { voltage: '5V' } })).toEqual([expect.stringMatching(/"specs" need a category/)]);
  });

  it('refuses a value the primary spec contradicts (the sheet and the order would differ)', () => {
    expect(errorsOf({ ...CAP, value: '1uF' })).toEqual([expect.stringMatching(/value "1uF" and specs.capacitance "10uF" disagree/)]);
    // same part written two ways agrees
    expect(errorsOf({ ...CAP, value: '10µF', specs: { ...CAP.specs, capacitance: '10000nF' } })).toEqual([]);
    // a value that is not a plain rating is not compared
    expect(errorsOf({ ...CAP, value: '10uF 25V X5R' })).toEqual([]);
  });

  it('normalizes LCSC numbers and refuses what is not one', () => {
    const rec = checkPartData(v2({ ...CAP, suppliers: [{ supplier: 'jlcpcb', partNumber: '`c15850`' }] })).records[0]!;
    expect(rec.lcsc).toBe('C15850');
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'lcsc', partNumber: '15850' }] })).toEqual([expect.stringMatching(/"15850" is not an LCSC number/)]);
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'lcsc', partNumber: 'TBD' }] })).toEqual([expect.stringMatching(/is a placeholder/)]);
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'lcsc', partNumber: 'R123' }] })).toEqual([expect.stringMatching(/not an LCSC number/)]);
  });

  it('refuses two different LCSC numbers (jlcpcb and lcsc name the same catalog)', () => {
    const errs = errorsOf({ ...CAP, suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }, { supplier: 'jlcpcb', partNumber: 'C2' }] });
    expect(errs).toEqual([expect.stringMatching(/two different LCSC numbers, C1 and C2/)]);
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }, { supplier: 'jlcpcb', partNumber: 'c1' }] })).toEqual([]);
  });

  it('refuses an unknown supplier and two numbers at one distributor, but lets "other" list several', () => {
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'digkey', partNumber: 'X' }] })).toEqual([expect.stringMatching(/unknown supplier "digkey" \(did you mean "digikey"\?\)/)]);
    expect(
      errorsOf({ ...CAP, suppliers: [{ supplier: 'digikey', partNumber: 'A-ND' }, { supplier: 'digikey', partNumber: 'B-ND' }] }),
    ).toEqual([expect.stringMatching(/two different digikey part numbers/)]);
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'other', partNumber: 'shop1' }, { supplier: 'other', partNumber: 'shop2' }] })).toEqual([]);
  });

  it('refuses an alternate that is the part itself, and alternates beside a single-source claim', () => {
    expect(errorsOf({ ...CAP, alternates: [{ manufacturer: 'Samsung', mpn: 'cl21a106kaynnne' }] })).toEqual([expect.stringMatching(/is the part itself/)]);
    expect(errorsOf({ ...CAP, singleSource: 'only one maker' })).toEqual([expect.stringMatching(/"singleSource" says there is no alternate/)]);
  });

  it('refuses a component on a board feature', () => {
    expect(errorsOf({ ref: 'H1', value: 'M3', footprint: 'L:H', noPart: true, suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }] })).toEqual([
      'H1: "noPart" is true but the entry names component "H1"; a board feature has nothing to buy',
    ]);
  });
});

describe('version 2 completeness (missing data)', () => {
  it('lets "singleSource" stand in for alternates', () => {
    const { alternates: _drop, ...rest } = CAP;
    expect(gapsOf(rest)).toEqual([expect.stringMatching(/no "alternates"/)]);
    expect(gapsOf({ ...rest, singleSource: 'only Samsung makes this in 0805 at 25V' })).toEqual([]);
  });

  it('derives the footprint of a passive from its package (no footprint gap)', () => {
    const rec = checkPartData(v2(CAP)).records[0]!;
    expect(rec.footprint).toBe('Capacitor_SMD:C_0805_2012Metric');
  });

  it('exempts an off-board part from the footprint rule only', () => {
    const { package: _p, ...rest } = CAP;
    expect(gapsOf({ ...rest, offBoard: true })).toEqual([]);
    expect(gapsOf(rest)).toEqual([expect.stringMatching(/no "footprint"/)]);
  });

  it('calls a placeholder MPN wrong, not missing: missing data is an absent key', () => {
    expect(errorsOf({ ...CAP, mpn: 'TBD' })).toEqual([expect.stringMatching(/"mpn" "TBD" is a placeholder/)]);
    expect(gapsOf({ ...CAP, mpn: 'TBD' })).toEqual([]);
    expect(gapsOf({ ...CAP, mpn: undefined })).toEqual([expect.stringMatching(/no "mpn"/)]);
  });

  it('asks for a category when the prefix cannot imply one, and checks no specs without it', () => {
    expect(gapsOf({ ...CAP, ref: 'X1', category: undefined, specs: undefined, footprint: 'Lib:X' })).toEqual([expect.stringMatching(/no "category" and prefix X does not imply one/)]);
  });

  it('infers the category from an unambiguous prefix, and says so in the record', () => {
    const rec = checkPartData(v2({ ...CAP, category: undefined })).records[0]!;
    expect(rec).toMatchObject({ category: 'capacitor', categorySource: 'inferred' });
    expect(gapsOf({ ...CAP, category: undefined })).toEqual([]);
  });

  it('reports one gap per missing thing, every part, in manifest order', () => {
    const gaps = gapsOf({ ref: 'R1', value: '10k' }, { ref: 'C2', value: '1uF', category: 'capacitor' });
    expect(gaps.filter((g) => g.startsWith('R1:'))).toHaveLength(5 + 4); // mpn, manufacturer, footprint, suppliers, alternates + 4 specs; its value gives the resistance
    expect(gaps.filter((g) => g.startsWith('C2:'))).toHaveLength(5 + 3);
    expect(gaps.findIndex((g) => g.startsWith('C2:'))).toBeGreaterThan(gaps.findLastIndex((g) => g.startsWith('R1:')));
  });
});

describe('missing-field examples', () => {
  it('shows an example that fits the category, where one field name serves several', () => {
    const part = (ref: string, category: string): Record<string, unknown> => ({ ...CAP, ref, category, value: 'X', specs: ref === 'Y1' ? { type: 'crystal' } : {} });
    const crystal = gapsOf(part('Y1', 'crystal')).join('\n');
    expect(crystal).toMatch(/specs\.tolerance .*like "±20ppm"/);
    expect(crystal).toMatch(/specs\.frequency .*like "16MHz"/);
    expect(gapsOf(part('Q1', 'transistor')).join('\n')).toMatch(/specs\.type .*like "n-mosfet"/);
  });
});

describe('version 2 common fields', () => {
  const COMMON = {
    tempRange: '-55°C..125°C', qualifications: ['AEC-Q200-G1', 'UL'], msl: '2a', rohs: true, dnp: false,
    lifecycle: { status: 'Active', asOf: '2026-12-01', source: 'maker page' },
  };
  it('reads every one into the record', () => {
    const report = checkPartData(v2({ ...CAP, ...COMMON, suppliers: [{ supplier: 'lcsc', partNumber: 'C15850', packaging: 'Reel' }] }));
    expect(report.errors).toEqual([]);
    expect(report.gaps).toEqual([]);
    expect(report.records[0]).toMatchObject({
      tempRange: { range: { min: -55, max: 125 } }, qualifications: ['AEC-Q200-G1', 'UL'], msl: '2a', rohs: true, dnp: false,
      lifecycle: { status: 'active', asOf: '2026-12-01', source: 'maker page' }, suppliers: [{ supplier: 'lcsc', partNumber: 'C15850', packaging: 'reel' }],
    });
    expect(checkPartData(v2({ ...CAP, dnp: true })).records[0]!.dnp).toBe(true);
  });

  it('are optional: the baseline without them has no gap', () => {
    expect(gapsOf(CAP)).toEqual([]);
  });

  it.each([
    [{ tempRange: -40 }, /"tempRange" must be a string/], [{ msl: 3 }, /"msl" must be a string/], [{ rohs: 'yes' }, /"rohs" must be true or false/],
    [{ dnp: 'no' }, /"dnp" must be true or false/], [{ qualifications: 'UL' }, /"qualifications" must be an array of strings/],
    [{ qualifications: [1] }, /"qualifications" must be an array of strings/], [{ lifecycle: 'active' }, /"lifecycle" must be/], [{ lifecycle: {} }, /"lifecycle" must be/],
    [{ lifecycle: { status: 'active', asOf: 2026 } }, /"lifecycle" must be/],
    [{ suppliers: [{ supplier: 'lcsc', partNumber: 'C1', packaging: 1 }] }, /packaging must be one of cut_tape/],
    [{ alternates: [{ manufacturer: 'M', mpn: 'X', specs: 'no' }] }, /alternates\[0\]\."specs" must be an object/],
    [{ alternates: [{ manufacturer: 'M', mpn: 'X', specs: { voltage: 25 } }] }, /alternates\[0\]\."specs\.voltage" must be a string/],
    [{ alternates: [{ manufacturer: 'M', mpn: 'X', tempRange: 5 }] }, /alternates\[0\]\."tempRange" must be a string/],
    [{ alternates: [{ manufacturer: 'M', mpn: 'X', qualifications: 'UL' }] }, /alternates\[0\]\."qualifications" must be an array/],
    [{ alternates: [{ manufacturer: 'M', mpn: 'X', voltage: '25V' }] }, /alternates\[0\]\."voltage" is not a known field/],
  ] as [Record<string, unknown>, RegExp][])('refuses the wrong JSON type in %j', (extra, re) => {
    expect(shapeOf({ version: 2, parts: [{ ...CAP, ...extra }] })).toEqual([expect.stringMatching(re)]);
  });

  it.each([
    [{ tempRange: '..125°C' }, /tempRange: .*open on one side/], [{ qualifications: ['AEC-Q200-G9'] }, /qualifications: "AEC-Q200-G9" is not known \(did you mean "AEC-Q200-G/],
    [{ msl: '7' }, /msl "7" is not a moisture sensitivity level/], [{ lifecycle: { status: 'activ' } }, /lifecycle status "activ" is not known \(did you mean "active"/],
    [{ lifecycle: { status: 'active', asOf: '2026-12' } }, /is not a date/],
    [{ lifecycle: { status: 'active', asOf: '2026-02-30' } }, /lifecycle\.asOf "2026-02-30" is not a date/], [{ lifecycle: { status: 'active', asOf: 'May' } }, /is not a date/],
    [{ suppliers: [{ supplier: 'lcsc', partNumber: 'C15850', packaging: 'reels' }] }, /unknown packaging "reels" \(did you mean "reel"/],
    [{ alternates: [{ manufacturer: 'Murata', mpn: 'GRM', specs: { voltage: '25' } }] }, /alternate Murata GRM: specs\.voltage: .*no unit/],
    [{ alternates: [{ manufacturer: 'Murata', mpn: 'GRM', tempRange: 'hot' }] }, /alternate Murata GRM: tempRange: /],
    [{ alternates: [{ manufacturer: 'Murata', mpn: 'GRM', qualifications: ['ISO'] }] }, /alternate Murata GRM: qualifications: /],
  ] as [Record<string, unknown>, RegExp][])('names an unreadable value in %j', (extra, re) => {
    expect(errorsOf({ ...CAP, ...extra })).toEqual([expect.stringMatching(re)]);
  });
});

describe('version 2 top-level fields', () => {
  const doc = (extra: object) => ({ version: 2, parts: [CAP], ...extra });
  it('keeps requirements and accepts $schema', () => {
    const m = parse(doc({ $schema: './parts.schema.json', requirements: { tempRange: ' -40°C..85°C ', qualifications: ['UL'], rohs: true } }));
    expect(m.requirements).toEqual({ tempRange: '-40°C..85°C', qualifications: ['UL'], rohs: true });
  });
  it.each([
    [{ $schema: 1 }, /"\$schema" must be a string/], [{ requirements: [] }, /"requirements" must be an object/], [{ requirements: { temp: 'x' } }, /unknown field "temp"/],
    [{ requirements: { tempRange: 85 } }, /"requirements\.tempRange" must be a range/], [{ requirements: { qualifications: 'UL' } }, /"requirements\.qualifications" must be an array/],
    [{ requirements: { rohs: 'yes' } }, /"requirements\.rohs" must be true or false/],
  ] as [object, RegExp][])('refuses %j', (extra, re) => {
    expect(shapeOf(doc(extra))).toEqual([expect.stringMatching(re)]);
  });
  it('a version 1 manifest ignores them all, junk included', () => {
    const v1 = { version: 1, parts: [{ ref: 'R1', value: '10k' }] };
    const junk = { $schema: 1, requirements: 'x', version: 1, parts: [{ ref: 'R1', value: '10k', tempRange: 1, msl: 3, rohs: 'q', dnp: 'q', lifecycle: 0, qualifications: 1 }] };
    expect(parse(junk)).toEqual(parse(v1));
    expect(renderManifest(parse(junk))).toBe(renderManifest(parse(v1)));
  });
});
