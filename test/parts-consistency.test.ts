import { describe, it, expect } from 'vitest';
import { parseManifest, compareRefs, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { checkPartData, type PartDataReport } from '../src/kicad/parts/data.js';
import { flatJson } from './helpers/flat-manifest.js';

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
  const { manifest, findings } = parseManifest(flatJson({ version, ...top, parts }));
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

  it('asks nothing of a part that is not fitted, and still asks it of a fitted entry of the same component', () => {
    const top = need({ tempRange: '-40°C..105°C', qualifications: ['AEC-Q200-G1'], rohs: true });
    expect(all(check([{ ...IC, dnp: true }], top))).toEqual(CLEAN);
    expect(all(check([{ ...CAP, dnp: true }], top))).toEqual(CLEAN);
    // C5 fitted and C9 not, one component: the requirements are asked once, of C5
    const r = all(check([CAP, { ...CAP, ref: 'C9', dnp: true }], top));
    expect(r.errors).toEqual([]);
    expect(r.gaps).toEqual(['C5: no "tempRange"; the project requires -40°C..105°C', 'C5: no AEC-Q200-G1 in "qualifications"; the project requires it', 'C5: no "rohs"; the project requires RoHS parts']);
    // every other field is still asked of a part that is not fitted
    expect(all(check([{ ...IC, dnp: true, manufacturer: undefined }], top)).gaps).toEqual(['U2: no "manufacturer"; name who makes the part (it goes on the distributor carts)']);
  });

  it('does not name a part that is not fitted as one no required AEC standard reaches', () => {
    const top = need({ qualifications: ['AEC-Q100-G1'] });
    expect(all(check([{ ...CAP, dnp: true }], top)).warnings).toEqual([]);
    expect(all(check([CAP, { ...CAP, ref: 'C9', dnp: true }], top)).warnings).toEqual([expect.stringMatching(/does not cover C5; /)]);
  });

  it('the AEC advice names qualifications the manifest accepts', () => {
    const top = need({ qualifications: ['AEC-Q100-G1'] });
    const D1: Obj = { ref: 'D1', value: 'BAT54', category: 'diode', manufacturer: 'Nexperia', mpn: 'BAT54', footprint: 'L:SOD', suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }], singleSource: 'x' };
    const [warning] = all(check([CAP, D1], top)).warnings;
    expect(warning).toBe('requirements: AEC-Q100-G1 does not cover C5, D1; to ask for their automotive grade, add AEC-Q101 and one of AEC-Q200-G0 to AEC-Q200-G4');
    // what it names is accepted as a requirement
    for (const q of ['AEC-Q101', 'AEC-Q200-G0', 'AEC-Q200-G4']) expect(all(check([IC], need({ qualifications: [q] }))).errors).toEqual([]);
    expect(all(check([IC], need({ qualifications: ['AEC-Q200'] }))).errors).toEqual([expect.stringMatching(/"AEC-Q200" is not known/)]);
  });

  it('asks nothing of a board feature, and names an unreadable requirement once', () => {
    expect(all(check([{ ref: 'H1', value: 'M3', footprint: 'L:H', noPart: true }], need({ tempRange: '-40°C..85°C', rohs: true })))).toEqual(CLEAN);
    expect(all(check([CAP, IC], need({ tempRange: '..85°C' })))).toEqual({ ...CLEAN, errors: [expect.stringMatching(/^requirements: tempRange: .*open on one side/)] });
    expect(all(check([IC], need({ qualifications: ['ISO'] }))).errors).toEqual([expect.stringMatching(/^requirements: qualifications: "ISO" is not known/)]);
  });
});

describe('one part is one component', () => {
  const C9: Obj = { ...CAP, ref: 'C9' };
  it('entries that name one component state it once, so they cannot disagree', () => {
    const r = check([CAP, C9]);
    expect(all(r)).toEqual(CLEAN);
    expect(r.records.map((x) => [x.ref, x.component, x.mpn])).toEqual([['C5', 'CL21B106KAYQNNE', 'CL21B106KAYQNNE'], ['C9', 'CL21B106KAYQNNE', 'CL21B106KAYQNNE']]);
  });

  it('one fault in a part used many times is one finding', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...CAP, ref: `C${i + 1}`, specs: specs({ voltage: 'lots', tolerance: undefined }) }));
    const r = all(check(many));
    expect(r.errors).toEqual([expect.stringMatching(/^C1, C2, C3 and 37 more \(component "CL21B106KAYQNNE"\): specs\.voltage: /)]);
    expect(r.gaps).toEqual([expect.stringMatching(/^C1, C2, C3 and 37 more \(component "CL21B106KAYQNNE"\): no specs\.tolerance/)]);
  });

  it.each([
    ['specs', { specs: specs({ voltage: '16V' }) }],
    ['spelling', { mpn: 'cl21b106 kayqnne' }],
    ['manufacturer', { manufacturer: 'Kemet' }],
  ])('one MPN on two components is one error, whatever else differs (%s)', (_what, change) => {
    expect(all(check([CAP, { ...C9, ...change }]))).toEqual({
      ...CLEAN,
      errors: [expect.stringMatching(/^component "CL21B106KAYQNNE" \(C5\) and component ".*" \(C9\) are one part \(MPN CL21B106KAYQNNE\); keep one and name it in every entry$/)],
    });
  });

  it('a board feature is in none of this', () => {
    const h = (ref: string, footprint: string): Obj => ({ ref, value: 'hole', footprint, noPart: true });
    expect(all(check([h('H1', 'L:A'), h('H2', 'L:B')]))).toEqual(CLEAN);
  });

  it('one LCSC number on two MPNs is an error; one value on two MPNs is not', () => {
    const other = { ...C9, mpn: 'GRM21BZ71E106KE15L', manufacturer: 'Murata', alternates: [{ manufacturer: 'Samsung', mpn: 'CL21B106KAYQNNE' }] };
    expect(all(check([CAP, other]))).toEqual({ ...CLEAN, errors: [expect.stringMatching(/same LCSC number C15850 but different MPNs, CL21B106KAYQNNE and GRM21BZ71E106KE15L; JLCPCB would place one part on both/)] });
    expect(all(check([CAP, { ...other, suppliers: [{ supplier: 'lcsc', partNumber: 'C77' }] }]))).toEqual(CLEAN);
  });

  it('MPNs that only look alike are a warning, and stay two parts', () => {
    const u = (ref: string, mpn: string): Obj => ({ ...IC, ref, mpn, suppliers: [{ supplier: 'digikey', partNumber: `${mpn}-ND` }] });
    expect(all(check([u('U2', 'BAT54O'), u('U3', 'BAT540')]))).toEqual({ ...CLEAN, warnings: [expect.stringMatching(/"BAT54O" \(U2\) and component "BAT540" \(U3\) have MPNs that differ only in O\/0 or I\/1\/L/)] });
  });

  it('refdes sort naturally', () => {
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

  it.each([
    [{ value: 'TBD' }, CAP, '"value" "TBD"'], [{ rationale: 'TBD' }, CAP, '"rationale" "TBD"'], [{ group: '?' }, CAP, '"group" "?"'],
    [{ libId: 'TBD' }, CAP, '"libId" "TBD"'], [{ package: 'N/A' }, CAP, '"package" "N/A"'], [{ category: 'tbd' }, CAP, '"category" "tbd"'],
    [{ lifecycle: { status: 'active', source: 'TBD' } }, IC, '"lifecycle.source" "TBD"'], [{ lifecycle: { status: 'active', asOf: 'TBD' } }, IC, '"lifecycle.asOf" "TBD"'],
    [{ lifecycle: { status: 'tbd' } }, IC, '"lifecycle.status" "tbd"'], [{ tempRange: 'TBD' }, IC, '"tempRange" "TBD"'], [{ msl: 'unknown' }, IC, '"msl" "unknown"'],
    [{ qualifications: ['TBD'] }, IC, '"qualifications" "TBD"'], [{ suppliers: [{ supplier: 'digikey', partNumber: 'A-ND', packaging: 'tbd' }] }, IC, 'digikey "packaging" "tbd"'],
    [{ suppliers: [{ supplier: 'tbd', partNumber: 'A-ND' }] }, IC, 'supplier "tbd"'],
    // (category, lifecycle status, supplier and packaging are read lowercased, as they are written back)
  ] as [Obj, Obj, string][])('a placeholder in any field is one error naming it: %j', (change, base, what) => {
    const r = all(check([{ ...base, ...change }]));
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

  it('a board feature names no component', () => {
    const h = (extra: Obj) => all(check([{ ref: 'H1', value: 'M3', footprint: 'L:H', noPart: true, ...extra }])).errors;
    for (const extra of [{ manufacturer: 'Acme' }, { alternates: [{ manufacturer: 'A', mpn: 'B' }] }, { suppliers: [{ supplier: 'other', partNumber: 'B' }] }]) {
      expect(h(extra)).toEqual(['H1: "noPart" is true but the entry names component "H1"; a board feature has nothing to buy']);
    }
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
    const h = (ref: string, footprint: string): Obj => ({ ref, value: 'pad', footprint, noPart: true });
    expect(all(check([h('H1', 'L:A'), h('H2', 'L:B')])).errors).toEqual([]);
  });
});
