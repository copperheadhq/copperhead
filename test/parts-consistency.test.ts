import { describe, it, expect } from 'vitest';
import { parseManifest, compareRefs, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { checkPartData, type PartDataReport } from '../src/kicad/parts/data.js';

// add-structured-part-specs, design D11 to D16: what the board needs, what an
// alternate may differ in, and whether the entries agree with each other.

type Obj = Record<string, unknown>;
const CAP: Obj = {
  ref: 'C5', value: '10uF', category: 'capacitor', manufacturer: 'Samsung', mpn: 'CL21B106KAYQNNE', package: '0805',
  suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }], alternates: [{ manufacturer: 'Murata', mpn: 'GRM21BZ71E106KE15L' }],
  specs: { technology: 'mlcc', capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X7R' }, verified: true,
};
const IC: Obj = {
  ref: 'U2', value: 'LT3045', manufacturer: 'Linear Technology', mpn: 'LT3045EDD', footprint: 'L:DFN', suppliers: [{ supplier: 'digikey', partNumber: 'LT3045EDD-ND' }], singleSource: 'only maker',
};
const specs = (extra: Obj): Obj => ({ ...(CAP.specs as Obj), ...extra });
const alt = (extra: Obj): Obj => ({ ...CAP, alternates: [{ manufacturer: 'Murata', mpn: 'GRM', ...extra }] });

function check(parts: Obj[], top: Obj = {}, version = 2): PartDataReport {
  const { manifest, findings } = parseManifest(JSON.stringify({ version, ...top, parts }));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return checkPartData(manifest as PartsManifest);
}
const all = (r: PartDataReport) => ({ errors: r.errors.map((x) => x.detail), gaps: r.gaps.map((x) => x.detail), warnings: r.warnings.map((x) => x.detail) });
const CLEAN = { errors: [], gaps: [], warnings: [] };

it('the baselines have no finding', () => {
  expect(all(check([CAP, IC]))).toEqual(CLEAN);
});

describe('alternates are held to the part', () => {
  it('a lower voltage is an error naming the part, the alternate and both values', () => {
    expect(all(check([alt({ specs: { voltage: '16V' } })]))).toEqual({ ...CLEAN, errors: ['C5: alternate Murata GRM: rated voltage: 16V is less than 25V'] });
  });

  it('a better one is fine; a dielectric upgrade is allowed and a downgrade is not', () => {
    expect(all(check([alt({ specs: { voltage: '50V', tolerance: '5%', dielectric: 'C0G' } })]))).toEqual(CLEAN);
    expect(all(check([alt({ specs: { dielectric: 'Y5V' } })])).errors).toEqual([expect.stringContaining('Y5V may not replace X7R')]);
  });

  it('holds it to the temperature range and qualifications too', () => {
    const part = { tempRange: '-55°C..125°C', qualifications: ['AEC-Q200-G1'] };
    expect(all(check([{ ...alt({ tempRange: '-40°C..85°C', qualifications: ['UL'] }), ...part }])).errors).toEqual([
      expect.stringContaining('temperature range: -40°C..85°C does not cover -55°C..125°C'),
      expect.stringContaining('qualifications: it lacks AEC-Q200-G1'),
    ]);
  });

  it('what it does not state, or states under other conditions, is reported unknown and is no finding', () => {
    const coil = {
      ...IC, ref: 'L1', value: '10uH', mpn: 'XAL', singleSource: undefined, manufacturer: 'Coilcraft',
      specs: { type: 'power', inductance: '10uH', current: '2A', isat: '3A @ 30%', dcr: '50mΩ', shielding: 'shielded' },
      alternates: [{ manufacturer: 'TDK', mpn: 'SPM', specs: { isat: '3.2A @ 10%', dcr: '40mΩ' } }],
    };
    const r = check([coil]);
    expect(all(r)).toEqual(CLEAN);
    const by = Object.fromEntries(r.records[0]!.alternates[0]!.comparison.map((c) => [c.field, c.result]));
    expect(by).toEqual({ type: 'unknown', inductance: 'unknown', current: 'unknown', isat: 'unknown', dcr: 'match', shielding: 'unknown' });
  });

  it('the same part number from another maker is an alternate; from the same maker it is the part itself', () => {
    const fet = (a: Obj): Obj => ({ ...IC, ref: 'U9', mpn: '2N7002', manufacturer: 'Nexperia', singleSource: undefined, alternates: [a] });
    expect(all(check([fet({ manufacturer: 'onsemi', mpn: '2N7002' })]))).toEqual(CLEAN);
    expect(all(check([fet({ manufacturer: 'Nexperia USA Inc.', mpn: '2n7002' })])).errors).toEqual([expect.stringContaining('is the part itself')]);
    // with no maker stated, nothing can be said beyond that the maker is missing
    expect(all(check([{ ...fet({ manufacturer: 'onsemi', mpn: '2N7002' }), manufacturer: undefined }]))).toEqual({ ...CLEAN, gaps: [expect.stringContaining('no "manufacturer"')] });
  });

  it('an alternate from the same company, under an acquired brand, is no second source', () => {
    const r = all(check([{ ...IC, singleSource: undefined, alternates: [{ manufacturer: 'Analog Devices', mpn: 'ADM7150' }] }]));
    expect(r).toEqual({ ...CLEAN, gaps: [expect.stringMatching(/no "alternates" from another manufacturer: Analog Devices and Linear Technology are the same manufacturer/)] });
    const two = [{ manufacturer: 'Analog Devices', mpn: 'ADM7150' }, { manufacturer: 'TI', mpn: 'TPS7A47' }];
    expect(all(check([{ ...IC, singleSource: undefined, alternates: two }]))).toEqual(CLEAN);
  });
});

describe('project requirements', () => {
  const need = (requirements: Obj) => ({ requirements });
  it('a part narrower than the product is an error, one that does not say is a gap, one that covers it is fine', () => {
    const top = need({ tempRange: '-40°C..105°C' });
    expect(all(check([{ ...IC, tempRange: '0°C..70°C' }], top))).toEqual({ ...CLEAN, errors: ["U2: tempRange 0°C..70°C does not cover the product's range, -40°C..105°C"] });
    expect(all(check([IC], top))).toEqual({ ...CLEAN, gaps: ['U2: no "tempRange"; the project requires -40°C..105°C'] });
    expect(all(check([{ ...IC, tempRange: '-40°C..125°C' }], top))).toEqual(CLEAN);
  });

  it('asks for each missing qualification and for RoHS', () => {
    const top = need({ qualifications: ['UL', 'VDE'], rohs: true });
    expect(all(check([{ ...IC, qualifications: ['UL'] }], top)).gaps).toEqual([expect.stringContaining('no VDE in "qualifications"; the project requires it'), expect.stringContaining('no "rohs"')]);
    expect(all(check([{ ...IC, qualifications: ['UL', 'VDE'], rohs: false }], top))).toEqual({ ...CLEAN, errors: [expect.stringContaining('"rohs" is false')] });
    expect(all(check([{ ...IC, qualifications: ['vde', 'ul'], rohs: true }], top))).toEqual(CLEAN);
    expect(all(check([IC], need({ rohs: false })))).toEqual(CLEAN);
  });

  it('asks nothing of a board feature, and names an unreadable requirement once', () => {
    expect(all(check([{ ref: 'H1', value: 'M3', footprint: 'L:H', noPart: true }], need({ tempRange: '-40°C..85°C', rohs: true })))).toEqual(CLEAN);
    expect(all(check([CAP, IC], need({ tempRange: '..85°C' })))).toEqual({ ...CLEAN, errors: [expect.stringMatching(/^requirements: tempRange: .*open on one side/)] });
    expect(all(check([IC], need({ qualifications: ['ISO'] }))).errors).toEqual([expect.stringMatching(/^requirements: qualifications: "ISO" is not known/)]);
  });
});

describe('entries for one part agree', () => {
  const C9: Obj = { ...CAP, ref: 'C9' };
  it('two like entries are fine, however the same thing is written', () => {
    expect(all(check([CAP, C9]))).toEqual(CLEAN);
    const same = { ...C9, mpn: 'cl21b106 kayqnne', manufacturer: 'Samsung Electro-Mechanics', specs: specs({ capacitance: '10000nF', voltage: '25 V' }), alternates: [{ manufacturer: 'Murata Electronics', mpn: 'grm21bz71e106ke15l' }] };
    expect(all(check([CAP, same]))).toEqual(CLEAN);
  });

  it.each([
    ['specs.voltage: 25V and 16V', { specs: specs({ voltage: '16V' }) }],
    ['manufacturer: Samsung and Kemet', { manufacturer: 'Kemet' }],
    ['footprint: ', { package: undefined, footprint: 'L:Other' }],
    ['LCSC number: C15850 and C999', { suppliers: [{ supplier: 'lcsc', partNumber: 'C999' }] }],
    ['alternates: Murata GRM21BZ71E106KE15L and TDK C2012', { alternates: [{ manufacturer: 'TDK', mpn: 'C2012' }] }],
  ])('a difference is one error naming both and the field (%s)', (what, change) => {
    expect(all(check([CAP, { ...C9, ...change }]))).toEqual({ ...CLEAN, errors: [expect.stringContaining(`C5 and C9 are one part (MPN CL21B106KAYQNNE) but disagree on ${what}`)] });
  });

  it.each([
    ['tempRange', { tempRange: '-55°C..125°C' }, { tempRange: '-40°C..85°C' }], ['qualifications', { qualifications: ['UL'] }, { qualifications: ['VDE'] }],
    ['category', { ref: 'U1', category: 'ic' }, { ref: 'U3', category: 'module' }],
    ['digikey part number', {}, { suppliers: [{ supplier: 'digikey', partNumber: 'X-ND' }] }],
    ['mouser part number', { suppliers: [{ supplier: 'mouser', partNumber: 'A' }] }, { suppliers: [{ supplier: 'mouser', partNumber: 'B' }] }],
  ] as [string, Obj, Obj][])('%s is compared too', (what, a, b) => {
    expect(all(check([{ ...IC, ...a }, { ...IC, ref: 'U3', ...b }])).errors).toEqual([expect.stringContaining(`disagree on ${what}: `)]);
  });

  it('a field only one of them states is no conflict, and lists in another order agree', () => {
    expect(all(check([{ ...CAP, tempRange: '-55°C..125°C', qualifications: ['UL'], specs: specs({ thickness: '1mm' }) }, C9]))).toEqual(CLEAN);
    expect(all(check([CAP, { ...C9, alternates: undefined, singleSource: 'chosen here' }]))).toEqual(CLEAN);
    const u = (ref: string, q: string[], c: string): Obj => ({ ...IC, ref, category: 'module', qualifications: q, specs: { certifications: c } });
    expect(all(check([u('U2', ['UL', 'VDE'], 'FCC ID, CE'), u('U3', ['VDE', 'UL'], 'ce, FCC ID')]))).toEqual(CLEAN);
  });

  it('a board feature sharing an MPN word with nothing is left out', () => {
    const h = (ref: string, footprint: string): Obj => ({ ref, value: 'hole', footprint, noPart: true });
    expect(all(check([h('H1', 'L:A'), h('H2', 'L:B')]))).toEqual(CLEAN);
  });

  it('one LCSC number on two MPNs is an error; one value on two MPNs is not', () => {
    const other = { ...C9, mpn: 'GRM21BZ71E106KE15L', manufacturer: 'Murata', alternates: [{ manufacturer: 'Samsung', mpn: 'CL21B106KAYQNNE' }] };
    expect(all(check([CAP, other]))).toEqual({ ...CLEAN, errors: [expect.stringMatching(/C5 \(CL21B106KAYQNNE\) and C9 \(GRM21BZ71E106KE15L\) have the same LCSC number C15850 but different MPNs/)] });
    expect(all(check([CAP, { ...other, suppliers: [{ supplier: 'lcsc', partNumber: 'C77' }] }]))).toEqual(CLEAN);
  });

  it('MPNs that only look alike are a warning, and stay two parts', () => {
    const u = (ref: string, mpn: string): Obj => ({ ...IC, ref, mpn, suppliers: [{ supplier: 'digikey', partNumber: `${mpn}-ND` }] });
    expect(all(check([u('U2', 'BAT54O'), u('U3', 'BAT540')]))).toEqual({ ...CLEAN, warnings: [expect.stringMatching(/U2 \(BAT54O\) and U3 \(BAT540\) have MPNs that differ only in O\/0 or I\/1\/L/)] });
  });

  it('names refdes in natural order, whatever order the file has', () => {
    expect(all(check([{ ...CAP, ref: 'C10', specs: specs({ voltage: '16V' }) }, { ...CAP, ref: 'C2' }])).errors).toEqual([expect.stringContaining('C2 and C10 are one part')]);
    expect(['R10', 'R2', 'C1', 'R2A', 'r1'].sort(compareRefs)).toEqual(['C1', 'r1', 'R2', 'R2A', 'R10']);
  });
});

describe('placeholders and lifecycle', () => {
  it.each([
    [{ mpn: 'TBD' }, '"mpn" "TBD"'], [{ manufacturer: '-' }, '"manufacturer" "-"'], [{ manufacturer: 'Unknown' }, '"manufacturer" "Unknown"'], [{ package: undefined, footprint: '?' }, '"footprint" "?"'],
    [{ suppliers: [{ supplier: 'mouser', partNumber: 'N/A' }] }, 'mouser part number "N/A"'], [{ alternates: [{ manufacturer: 'Murata', mpn: 'TBD' }] }, 'alternate "mpn" "TBD"'],
    [{ alternates: [{ manufacturer: 'TBD', mpn: 'GRM' }] }, 'alternate "manufacturer" "TBD"'], [{ alternates: undefined, singleSource: 'TBD' }, '"singleSource" "TBD"'],
    [{ specs: specs({ voltage: 'TBD' }) }, 'specs.voltage: "TBD"'],
  ] as [Obj, string][])('%j is wrong data, not missing data', (change, what) => {
    const r = all(check([{ ...CAP, ...change }]));
    expect(r.errors).toEqual([expect.stringContaining(`${what} is a placeholder; leave the field out until it is known`)]);
    expect(r.gaps.filter((g) => !/footprint/.test(g))).toEqual([]);
  });

  it('obsolete is an error; winding down is a warning; active is nothing', () => {
    const life = (status: string) => all(check([{ ...IC, lifecycle: { status } }]));
    expect(life('obsolete')).toEqual({ ...CLEAN, errors: [expect.stringContaining('lifecycle is obsolete')] });
    expect(life('nrnd')).toEqual({ ...CLEAN, warnings: [expect.stringContaining('not recommended for new designs')] });
    expect(life('ltb')).toEqual({ ...CLEAN, warnings: [expect.stringContaining('last-time buy')] });
    expect(life('active')).toEqual(CLEAN);
  });
});

it('a version 1 manifest gets none of these findings', () => {
  const r = check([{ ...CAP, mpn: 'TBD' }, { ...CAP, ref: 'C9', mpn: 'TBD', footprint: 'L:X' }, { ...CAP, ref: 'C2', lifecycle: { status: 'obsolete' } }], { requirements: { rohs: true } }, 1);
  expect(all(r)).toEqual(CLEAN);
});

describe('edges of the rules', () => {
  it('an alternate that says more than the part is reported, not judged', () => {
    const r = check([alt({ specs: { thickness: '1mm' } })]);
    expect(all(r)).toEqual(CLEAN);
    const by = Object.fromEntries(r.records[0]!.alternates[0]!.comparison.map((c) => [c.field, c.reason]));
    expect(by.thickness).toBe('the part does not state it');
    expect(by.voltage).toBe('the substitute does not state it');
  });

  it('one distributor number listed twice is fine; two different ones are not', () => {
    const at = (...n: string[]): Obj => ({ ...IC, suppliers: n.map((partNumber) => ({ supplier: 'digikey', partNumber })) });
    expect(all(check([at('A-ND', 'A-ND')]))).toEqual(CLEAN);
    expect(all(check([at('A-ND', 'B-ND')])).errors).toEqual(['U2: two different digikey part numbers, A-ND and B-ND']);
  });

  it('a board feature may name no supplier, alternate or maker, each said by name', () => {
    const h = (extra: Obj) => all(check([{ ref: 'H1', value: 'M3', footprint: 'L:H', noPart: true, ...extra }])).errors;
    expect(h({ manufacturer: 'Acme' })).toEqual([expect.stringContaining('the entry names a manufacturer')]);
    expect(h({ alternates: [{ manufacturer: 'A', mpn: 'B' }] })).toEqual([expect.stringContaining('the entry names alternates')]);
    expect(h({ suppliers: [{ supplier: 'other', partNumber: 'B' }] })).toEqual([expect.stringContaining('the entry names suppliers')]);
  });

  it('a wrong category is not also a missing one', () => {
    expect(all(check([{ ...IC, category: 'chip' }]))).toEqual({ ...CLEAN, errors: [expect.stringContaining('unknown category "chip"')] });
  });

  it('a gap says which kind of part needs the field', () => {
    const { technology, capacitance, voltage, tolerance } = CAP.specs as Record<string, string>;
    expect(all(check([{ ...CAP, specs: { technology, capacitance, voltage, tolerance } }])).gaps).toEqual(['C5: no specs.dielectric (dielectric); a capacitor of technology mlcc needs it, like "X7R"']);
    expect(all(check([{ ...CAP, specs: specs({ tolerance: undefined }) }])).gaps).toEqual(['C5: no specs.tolerance (tolerance); a capacitor needs it, like "±10%"']);
  });

  it.each(['2026-13-01', '2026-00-10', '2026-02-29'])('an impossible date %s is refused, not thrown on', (asOf) => {
    expect(all(check([{ ...IC, lifecycle: { status: 'active', asOf } }])).errors).toEqual([expect.stringContaining('is not a date')]);
  });

  it('two parts with no MPN yet, or two board features, are not one part', () => {
    const tbd = (ref: string, manufacturer: string): Obj => ({ ...IC, ref, mpn: 'TBD', manufacturer });
    expect(all(check([tbd('U2', 'TI'), tbd('U3', 'onsemi')])).errors).toEqual([expect.stringMatching(/^U2: "mpn" "TBD"/), expect.stringMatching(/^U3: "mpn" "TBD"/)]);
    const none = (ref: string, manufacturer: string): Obj => ({ ...IC, ref, mpn: undefined, manufacturer });
    expect(all(check([none('U2', 'TI'), none('U3', 'onsemi')])).errors).toEqual([]);
    const h = (ref: string, footprint: string): Obj => ({ ref, value: 'pad', mpn: 'PAD', footprint, noPart: true });
    expect(all(check([h('H1', 'L:A'), h('H2', 'L:B')])).errors).toEqual([]);
  });
});
