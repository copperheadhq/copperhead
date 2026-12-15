import { describe, it, expect } from 'vitest';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { manifestRows } from '../src/kicad/parts/rows.js';

// add-structured-part-specs: the version 2 manifest. Shape (JSON types) is
// parsed; meaning (categories, suppliers, specs, completeness) is judged by
// checkPartData. And a version 1 manifest must be untouched by all of it.

function parse(obj: unknown): PartsManifest {
  const { manifest, findings } = parseManifest(JSON.stringify(obj));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
}
const shapeOf = (obj: unknown): string[] => parseManifest(JSON.stringify(obj)).findings.map((f) => f.detail);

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
  specs: { capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X5R' },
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
    expect(errorsOf({ ...CAP, suppliers: [{ supplier: 'lcsc', partNumber: 'TBD' }] })).toEqual([expect.stringMatching(/not an LCSC number/)]);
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

  it('refuses suppliers or a manufacturer on a board feature', () => {
    expect(errorsOf({ ref: 'H1', value: 'M3', footprint: 'L:H', noPart: true, suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }] })).toEqual([
      expect.stringMatching(/"noPart" is true but the entry names suppliers/),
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

  it('treats a placeholder MPN as missing', () => {
    expect(gapsOf({ ...CAP, mpn: 'TBD' })).toEqual([expect.stringMatching(/no "mpn"/)]);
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
    expect(gaps.filter((g) => g.startsWith('R1:'))).toHaveLength(5 + 3); // mpn, manufacturer, footprint, suppliers, alternates + 3 specs
    expect(gaps.filter((g) => g.startsWith('C2:'))).toHaveLength(5 + 4);
    expect(gaps.findIndex((g) => g.startsWith('C2:'))).toBeGreaterThan(gaps.findLastIndex((g) => g.startsWith('R1:')));
  });
});

describe('missing-field examples', () => {
  it('shows an example that fits the category, where one field name serves several', () => {
    const part = (ref: string, category: string): Record<string, unknown> => ({ ...CAP, ref, category, value: 'X', specs: {} });
    const crystal = gapsOf(part('Y1', 'crystal')).join('\n');
    expect(crystal).toMatch(/specs\.tolerance .*like "±20ppm"/);
    expect(crystal).toMatch(/specs\.frequency .*like "16MHz"/);
    expect(gapsOf(part('Q1', 'transistor')).join('\n')).toMatch(/specs\.type .*like "n-mosfet"/);
  });
});
