import { describe, it, expect } from 'vitest';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { checkPartData, gapCounts, type PartDataReport } from '../src/kicad/parts/data.js';
import { specsFromDesign } from '../src/kicad/parts/categories.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { buildExport, SUPPLIERS } from '../src/kicad/bom-export.js';
import { importBom } from '../src/kicad/parts/import.js';
import { pinMapAgainst } from '../src/kicad/parts/agree.js';

// add-structured-part-specs, design D20 to D22: a part is stated once, under
// "components", and each refdes that uses it names it; what the design already
// says (the value, the footprint) is read from there.

type Obj = Record<string, unknown>;
const CAP: Obj = {
  category: 'capacitor', manufacturer: 'Samsung', mpn: 'CL21B106KAYQNNE', suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }],
  alternates: [{ manufacturer: 'Murata', mpn: 'GRM21BZ71E106KE15L' }], specs: { technology: 'mlcc', voltage: '25V', tolerance: '±10%', dielectric: 'X7R' }, verified: true,
};
const place = (ref: string, extra: Obj = {}): Obj => ({ ref, component: 'A', value: '10uF', package: '0805', ...extra });

const read = (components: Obj, parts: Obj[]) => parseManifest(JSON.stringify({ version: 2, components, parts }));
function parse(components: Obj, parts: Obj[]): PartsManifest {
  const { manifest, findings } = read(components, parts);
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
}
const check = (components: Obj, parts: Obj[]): PartDataReport => checkPartData(parse(components, parts));
const errors = (components: Obj, parts: Obj[]): string[] => check(components, parts).errors.map((e) => e.detail);

describe('components', () => {
  it('forty capacitors are one component and forty entries, complete, and one order line', () => {
    const m = parse({ A: CAP }, Array.from({ length: 40 }, (_, i) => place(`C${i + 1}`)));
    const r = checkPartData(m);
    expect([r.errors, r.gaps, r.warnings]).toEqual([[], [], []]);
    expect(r.records.every((x) => x.mpn === CAP.mpn && x.specs.capacitance?.from === 'value')).toBe(true);
    for (const s of SUPPLIERS) expect(buildExport(manifestRows(m), s, { boards: 1, spares: 0, includeUnverified: false }).lines).toHaveLength(1);
  });

  it('an entry that names no listed component is an error naming it; an unused component is a warning', () => {
    expect(errors({ A: CAP }, [place('C1', { component: 'B' }), place('C2')])).toEqual([expect.stringMatching(/^C1: .*"B"/)]);
    const r = check({ A: CAP, B: { mpn: 'ZZ' } }, [place('C1')]);
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.detail)).toEqual([expect.stringMatching(/component "B" is used by no entry/)]);
  });

  it('an entry that names none is a gap, not an error, and is not ordered as another part', () => {
    const r = check({ A: CAP }, [place('C1'), { ref: 'C2', value: '10uF', package: '0805' }]);
    expect(r.errors).toEqual([]);
    expect(r.gaps).toEqual([expect.objectContaining({ ref: 'C2', missing: 'component' })]);
  });

  it('part data on an entry, and entry data on a part, are errors that say where it goes', () => {
    expect(errors({ A: CAP }, [place('C1', { mpn: 'X' })])).toEqual([expect.stringMatching(/^C1: "mpn" .*component/)]);
    const wrong = read({ A: { ...CAP, footprint: 'L:F' } }, [place('C1')]);
    const said = wrong.manifest ? checkPartData(wrong.manifest).errors : wrong.findings;
    expect(said.map((f) => f.detail)).toEqual([expect.stringMatching(/"footprint" on a component; it belongs on the entry/)]);
  });

  it('an id that is a property of every object is no component', () => {
    for (const id of ['constructor', 'toString', '__proto__']) expect(errors({ A: CAP }, [place('C1'), place('C2', { component: id })])).toHaveLength(1);
  });

  it('counts the gaps by what is missing, and by refdes', () => {
    const gaps = check({ A: { ...CAP, manufacturer: undefined } }, [place('C1'), place('C2')]).gaps;
    expect(gaps).toHaveLength(1);
    expect(JSON.stringify(gapCounts(gaps))).toContain('manufacturer');
  });
});

describe('what the design already says', () => {
  it('the rating is read from the value, and a spec that says another is an error', () => {
    const stated = (capacitance: string): Obj => ({ A: { ...CAP, specs: { ...(CAP.specs as Obj), capacitance } } });
    expect(errors(stated('10000nF'), [place('C1')])).toEqual([]);
    expect(errors(stated('1uF'), [place('C1')])).toEqual([expect.stringContaining('value "10uF" and specs.capacitance "1uF" disagree')]);
  });

  it('an alternate is held to a rating only the value states', () => {
    const c = { ...CAP, alternates: [{ manufacturer: 'M', mpn: 'B', specs: { capacitance: '4.7uF' } }] };
    expect(errors({ A: c }, [place('C1')])).toEqual([expect.stringMatching(/alternate M B: capacitance/)]);
  });

  it('two refdes of one component with two ratings is an error', () => {
    expect(errors({ A: CAP }, [place('C1'), place('C2', { value: '1uF' })])).toEqual([expect.stringMatching(/C1 and C2 are one part \(component "A"\) but have the values 10uF and 1uF/)]);
  });

  it('two refdes of one component that write one rating two ways are a warning naming both, since the JLCPCB file splits them', () => {
    const r = check({ A: CAP }, [place('C1'), place('C2'), place('C3', { value: '10uF 25V' })]);
    expect([r.errors, r.gaps]).toEqual([[], []]);
    expect(r.warnings.map((w) => w.detail)).toEqual(['C1 and C3 are one part (component "A") but write the value as "10uF" and "10uF 25V"; the JLCPCB file gives each its own line, so write the value the same way']);
    // two ratings are the error alone; a part that is not fitted is on no JLCPCB line
    expect(check({ A: CAP }, [place('C1'), place('C2', { value: '1uF' })]).warnings).toEqual([]);
    expect(check({ A: CAP }, [place('C1'), place('C2', { value: '10uF 25V', dnp: true })]).warnings).toEqual([]);
  });

  it.each([
    ['Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical', { positions: '4', rows: '1', pitch: '2.54mm', orientation: 'vertical' }],
    ['Connector_PinHeader_2.54mm:PinHeader_2x05_P2.54mm_Vertical_SMD', { positions: '10', rows: '2', pitch: '2.54mm', orientation: 'vertical' }],
    ['Connector_JST:JST_PH_S2B-PH-K_1x02_P2.00mm_Horizontal', { positions: '2', rows: '1', pitch: '2.00mm', orientation: 'right-angle' }],
    ['Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12', {}],
  ])('a connector\'s geometry is read from its footprint name: %s', (footprint, want) => {
    const got = Object.fromEntries(Object.entries(specsFromDesign('connector', 'Conn', footprint)).map(([k, v]) => [k, v.text ?? v.raw]));
    expect(Object.keys(got).sort()).toEqual(Object.keys(want).sort());
    for (const [k, v] of Object.entries(want)) expect(got[k]!.replace('2.00', '2')).toBe(v.replace('2.00', '2'));
  });

  it('a connector spec that contradicts its footprint is an error naming both', () => {
    const conn = (pitch: string): Obj => ({ J: { category: 'connector', mpn: 'H4', specs: { series: 'header', pitch } } });
    const at = [{ ref: 'J1', component: 'J', value: 'Conn', footprint: 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical' }];
    expect(errors(conn('2.54 mm'), at)).toEqual([]);
    expect(errors(conn('2mm'), at)).toEqual([expect.stringMatching(/specs\.pitch "2mm" and footprint .* disagree/)]);
  });
});

describe('pinMap against the symbol', () => {
  it('finds a swapped pair, passes a match, and says when the symbol names no terminals', () => {
    expect(pinMapAgainst('1=G,2=S,3=D', { 1: 'G', 2: 'S', 3: 'D' })).toMatchObject({ swapped: [] });
    const r = pinMapAgainst('1=G,2=S,3=D', { 1: 'G', 2: 'D', 3: 'S' });
    expect(r.swapped).toHaveLength(2);
    expect(pinMapAgainst('1=G,2=S,3=D', { 1: '1', 2: '2', 3: '3' })).toMatchObject({ swapped: [], compared: false });
  });
});

describe('import makes components', () => {
  const table = (cols: string, ...rows: string[]): string => `| ${cols} |\n|${cols.split('|').map(() => '---').join('|')}|\n${rows.map((r) => `| ${r} |`).join('\n')}\n`;
  const COLS = 'Refdes | Value | Footprint | MPN | Manufacturer | LCSC';

  it('rows with one MPN share a component, named by the MPN, then the LCSC number, then the refdes', () => {
    const m = importBom(table(COLS, 'C1, C2 | 1uF | L:F | M1 | TDK | C11', 'C3 | 1uF | L:F | m1 | TDK | C11', 'C4 | 2uF | L:F | | | C22', 'R1 | 1k | L:F | | |')).manifest!;
    expect(Object.keys(m.components).sort()).toEqual(['C22', 'M1', 'R1']);
    expect(m.parts.map((p) => [p.ref, p.component])).toEqual([['C1', 'M1'], ['C2', 'M1'], ['C3', 'M1'], ['C4', 'C22'], ['R1', 'R1']]);
  });

  it.each([
    ['LCSC numbers', 'C1 | 1uF | L:F | M1 | TDK | C11', 'C2 | 1uF | L:F | M1 | TDK | C22'],
    ['manufacturers', 'C1 | 1uF | L:F | M1 | TDK | C11', 'C2 | 1uF | L:F | M1 | Murata | C11'],
    ['values', 'C1 | 1uF | L:F | M1 | TDK | C11', 'C2 | 2uF | L:F | M1 | TDK | C11'],
  ])('stops when rows with one MPN give two %s', (_what, a, b) => {
    const r = importBom(table(COLS, a, b));
    expect(r.manifest).toBeNull();
    expect(r.errors.join('\n')).toMatch(/M1/);
    expect(r.errors.join('\n')).toMatch(/C1/);
  });

  it('a test pad with nothing to buy is a board feature, with a note', () => {
    const r = importBom(table(COLS, 'TP1 | TestPoint | TestPoint:TestPoint_Pad_D1.0mm | | |', 'R1 | 1k | L:F | M | TI |'));
    expect(r.manifest!.parts.find((p) => p.ref === 'TP1')).toMatchObject({ noPart: true });
    expect(r.manifest!.parts.find((p) => p.ref === 'TP1')!.component).toBeUndefined();
    expect(r.notes.filter((n) => n.includes('TP1'))).toHaveLength(1);
  });

  it('a test point with only a DigiKey or Mouser number is a part to buy, and keeps the number', () => {
    const cols = `${COLS} | DigiKey | Mouser`;
    const r = importBom(
      table(
        cols,
        'TP1 | TestPoint | TestPoint:TestPoint_Keystone_5000-5004_Miniature | - | | | 36-5000-ND | 534-5000',
        'TP2 | TestPoint | TestPoint:TestPoint_Keystone_5000-5004_Miniature | | | | | 534-5001',
        'TP3 | TestPoint | TestPoint:TestPoint_Pad_D1.0mm | | | | |',
      ),
    );
    expect(r.errors).toEqual([]);
    const tp1 = r.manifest!.parts.find((p) => p.ref === 'TP1')!;
    const tp2 = r.manifest!.parts.find((p) => p.ref === 'TP2')!;
    expect(tp1.noPart).toBeUndefined();
    expect(tp2.noPart).toBeUndefined();
    const numbers = (ref: string) => r.manifest!.components?.[r.manifest!.parts.find((p) => p.ref === ref)!.component!]?.suppliers;
    expect(numbers('TP1')).toEqual([
      { supplier: 'digikey', partNumber: '36-5000-ND' },
      { supplier: 'mouser', partNumber: '534-5000' },
    ]);
    expect(numbers('TP2')).toEqual([{ supplier: 'mouser', partNumber: '534-5001' }]);
    // a test point with no number at all is still a pad
    expect(r.manifest!.parts.find((p) => p.ref === 'TP3')).toMatchObject({ noPart: true });
    expect(r.notes.filter((n) => n.includes('read as a pad'))).toEqual(['TP3: a test point with no part number is read as a pad, with nothing to buy ("noPart")']);
  });

  it('takes each symbol id from the schematic', () => {
    const r = importBom(table(COLS, 'R1 | 1k | L:F | M | TI |'), new Map([['R1', 'Device:R_Small']]));
    expect(r.manifest!.parts[0]!.libId).toBe('Device:R_Small');
  });
});
