import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ratingsInValue } from '../src/kicad/parts/categories.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { importBom, unreadV1Keys, upgradeManifest } from '../src/kicad/parts/import.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { manifestDrift, renderManifest } from '../src/kicad/parts/render.js';
import { runExportBom } from '../src/commands/export.js';
import { runPartsImport } from '../src/commands/parts.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs: what an end-to-end validation of the whole
// change found after its parts had each been tested.

type Entry = Record<string, unknown>;
const parse = (parts: Entry[], version = 2) => {
  const { manifest, findings } = parseManifest(flatJson({ version, parts }));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
};
const errors = (...parts: Entry[]): string[] => checkPartData(parse(parts)).errors.map((e) => e.detail);
const R1 = { ref: 'R1', value: '10k', package: '0603', manufacturer: 'Yageo', mpn: 'RC0603FR-0710KL', verified: true, suppliers: [{ supplier: 'lcsc', partNumber: 'C98220' }], singleSource: 'x', specs: { type: 'general', resistance: '10k', tolerance: '1%', power: '0.1W', composition: 'thick' } };

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'copperhead-val-'));
  dirs.push(root);
  await mkdir(path.join(root, 'docs'));
  for (const [f, t] of Object.entries(files)) await writeFile(path.join(root, 'docs', f), t);
  return root;
}

describe('the rating in a Value cell that says more', () => {
  it.each<[string, 'resistor' | 'capacitor' | 'crystal' | 'ic', string, number[]]>([
    ['alone', 'resistor', '4K7', [4700]],
    ['with a tolerance', 'resistor', '22k 1%', [22000]],
    ['after a chip size', 'resistor', '0805 22k', [22000]],
    ['a bare number first', 'resistor', '100 1%', [100]],
    ['a chip size alone among other text', 'resistor', '1206 1%', []],
    ['a power as a fraction', 'resistor', '1/4W 22k', [22000]],
    ['split by slashes', 'capacitor', '1uF/25V X5R', [1e-6]],
    ['before a chip size', 'resistor', '10k 0603', [10000]],
    ['a later bare number', 'resistor', '22k 50', [22000]],
    ['none', 'resistor', 'DNP', []],
    ['a category with no rating of its own', 'ic', '10k', []],
  ])('%s', (_, category, value, want) => {
    const got = ratingsInValue(category, value);
    expect(got).toHaveLength(want.length);
    got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 12));
  });

  it('two numbers apart are never run together', () => {
    expect(errors({ ...R1, specs: { resistance: '0805 22k' } })).toEqual([expect.stringMatching(/"0805 22k"/)]);
    expect(errors({ ...R1, value: 'x', specs: { power: '1 .5W' } })).toHaveLength(1);
    expect(errors({ ...R1, specs: { resistance: ' 10 k ', tolerance: '+1 / -1 %' } })).toEqual([]);
  });

  it('is held against specs', () => {
    expect(errors({ ...R1, value: '22k 1%' })).toEqual([expect.stringMatching(/value "22k 1%" and specs.resistance "10k" disagree/)]);
    expect(errors({ ...R1, value: '10k 1% 0603' })).toEqual([]);
    expect(errors({ ...R1, value: '10k 0603' })).toEqual([]);
    expect(errors({ ...R1, value: 'RSENSE' })).toEqual([]); // no rating in it to disagree
  });
});

describe('asymmetric tolerances', () => {
  const cap = (own: string, alt: string, field = 'tolerance'): string[] => errors({ ref: 'C1', value: '10uF', specs: { [field]: own }, alternates: [{ manufacturer: 'M', mpn: 'A', specs: { [field]: alt } }] });
  it('are compared side by side', () => {
    expect(cap('+30/-10%', '±20%')).toEqual([expect.stringMatching(/±20% reaches further than \+30\/-10% on one side/)]);
    expect(cap('-10/+30%', '±20%')).toHaveLength(1);
    expect(cap('+80/-20%', '±50%')).toHaveLength(1);
    expect(cap('±20%', '+30/-10%')).toHaveLength(1);
    expect(cap('+30/-10%', '±10%')).toEqual([]);
    expect(cap('+80/-20%', '+80/-20%')).toEqual([]);
    expect(cap('±20%', '+20/-10%')).toEqual([]);
  });
  it('two readings of one alternate must give both sides alike', () => {
    const c = (ref: string, tolerance: string) => ({ ref, value: '10uF', mpn: ref, specs: {}, alternates: [{ manufacturer: 'TDK', mpn: 'ALT', specs: { tolerance } }] });
    expect(errors(c('C1', '+30/-10%'), c('C2', '+10/-30%'))).toHaveLength(1);
    expect(errors(c('C1', '+30/-10%'), c('C2', '-10/+30%'))).toEqual([]);
    expect(errors(c('C1', '+30/-10%'), c('C2', '30%'))).toHaveLength(1);
    expect(errors(c('C1', '30%'), c('C2', '+30/-10%'))).toHaveLength(1);
    expect(errors(c('C1', '+30/-10%'), c('C2', '+30/-20%'))).toHaveLength(1);
    expect(errors(c('C1', '+30/-10%'), c('C2', '+20/-10%'))).toHaveLength(1);
  });
  it('a least value is held on both sides too (an oscillator\'s pull range)', () => {
    const x = (own: string, alt: string) => errors({ ref: 'OSC1', value: '25MHz', specs: { type: 'vcxo', pullRange: own }, alternates: [{ manufacturer: 'M', mpn: 'A', specs: { pullRange: alt } }] });
    expect(x('±50ppm', '+80/-40ppm')).toEqual([expect.stringMatching(/reaches less far/)]);
    expect(x('±50ppm', '+80/-60ppm')).toEqual([]);
  });
});

describe('which entries are one part', () => {
  it('an MPN carrying a note or markdown is an error, on the part or an alternate', () => {
    expect(errors({ ...R1, mpn: 'ABC (UNVERIFIED)' })).toEqual([expect.stringMatching(/"mpn" "ABC \(UNVERIFIED\)" is more than a part number; write "ABC"/)]);
    expect(errors({ ...R1, mpn: '`ABC`' })).toHaveLength(1);
    expect(errors({ ...R1, singleSource: undefined, alternates: [{ manufacturer: 'V', mpn: '**ABC**' }] })).toEqual([expect.stringMatching(/alternate "mpn"/)]);
    expect(errors({ ...R1, mpn: 'AB  C_1*' })).toEqual([]);
  });

  const r = (ref: string, x: Entry = {}): Entry => ({ ref, value: '10k', suppliers: [{ supplier: 'lcsc', partNumber: 'C25804' }], ...x });
  it('one LCSC number on two components is one part when an MPN is missing', () => {
    expect(errors(r('R1'), r('R2', { tempRange: '0..85°C' }))).toEqual([expect.stringMatching(/have the same LCSC number C25804, so they are one part; keep one/)]);
    expect(errors(r('R1', { mpn: 'M' }), r('R2'))).toHaveLength(1);
    expect(errors(r('R1'), r('R2', { value: '10k 1%' }))).toEqual([]); // one component
    expect(errors(r('R1'), { ref: 'H1', value: '22k', noPart: true })).toEqual([]);
  });
  it('one component with two values is an error even with no specs; text that is no rating is not compared', () => {
    expect(errors({ ref: 'R1', value: '10k', mpn: 'M' }, { ref: 'R2', value: '22k', mpn: 'M' })).toEqual(['R1 and R2 are one part (component "M") but have the values 10k and 22k; give one of them another component']);
    expect(errors({ ref: 'U1', value: 'LM358', mpn: 'M' }, { ref: 'U2', value: 'LM358DR', mpn: 'M' })).toEqual([]);
  });
});

describe('import', () => {
  const H = '| Refdes | Value | Footprint | MPN | LCSC |\n|---|---|---|---|---|\n';
  it('says a grouped row\'s count changes, and only when a cart ordered it', () => {
    const notes = importBom(`${H}| C5-C8 | 1uF | x:y | M | |\n| C1, C2 | 1uF | x:y | | C1525 |\n`).notes.filter((n) => n.includes('split'));
    expect(notes).toEqual([
      'row "C5-C8" was split into C5, C6, C7, C8, one entry each; the old DigiKey and Mouser files counted the row as 1 part per board, the new ones count 4',
      'row "C1, C2" was split into C1, C2, one entry each',
    ]);
  });

  it('keeps a row whose Value is empty', () => {
    const r = importBom(`${H}| J1 |  | x:y | M | |\n`);
    expect(r.errors).toEqual([]);
    expect(r.manifest!.parts[0]).toMatchObject({ ref: 'J1', value: '' });
    expect(upgradeManifest(parse([{ ref: 'J1', value: '', mpn: 'M', footprint: 'x:y' }], 1)).errors).toEqual([]);
  });

  it('leaves out every empty field, and the LCSC cell of a row with no part', () => {
    const r = importBom(`${H}| R1 | 10k |  | M | |\n| H1 | hole | x:y | (no part) | consign |\n`);
    expect(r.errors).toEqual([]);
    expect(r.manifest!.parts.map((p) => p.ref)).toEqual(['H1', 'R1']);
    expect(Object.values(r.manifest!.parts[1]!)).not.toContain('');
    expect(r.manifest!.parts[0]).toMatchObject({ noPart: true });
  });

  it('names the row of an LCSC cell that is not one number', () => {
    for (const cell of ['C25804 / C17414', 'consign']) {
      expect(importBom(`${H}| R1 | 10k | x:y | M | ${cell} |\n`).errors).toEqual([expect.stringMatching(/^row "R1": the LCSC cell ".*" is not one LCSC number/)]);
    }
  });

  it('reads an LED on a D refdes from its footprint or symbol', () => {
    const t = '| Refdes | Value | Footprint | MPN | Symbol |\n|---|---|---|---|---|\n';
    const cats = importBom(`${t}| D1 | RED | LED_SMD:LED_0603_1608Metric | A | |\n| D2 | RED | x:y | B | Device:LED |\n| D3 | 1N4148 | Diode_SMD:D_SOD-123 | C | Device:D |\n`).manifest!.parts.map((p) => p.category);
    expect(cats).toEqual(['led', 'led', 'diode']);
    expect(importBom(`${t}| U1 | DRV | LED_SMD:LED_0603_1608Metric | A | |\n`).manifest!.parts[0]!.category).toBe('ic');
    expect(upgradeManifest(parse([{ ref: 'D1', value: 'RED', package: '0603', libId: 'Device:LED' }], 1)).manifest!.parts[0]!.category).toBe('led');
  });

  it('a version 2 render comes back with its categories, specs and single source', () => {
    const m = parse([
      { ...R1, singleSource: 'only one' },
      { ref: 'R5', value: '10k', category: 'thermistor', mpn: 'NTC1', footprint: 'x:y', verified: true, specs: { type: 'ntc', resistance: '10k', tolerance: '1%', bValue: '3950K @ 25/50' } },
    ]);
    const back = importBom(renderManifest(m)).manifest!.parts;
    expect(back[0]).toMatchObject({ category: 'resistor', singleSource: 'only one', specs: R1.specs });
    expect(back[1]).toMatchObject({ category: 'thermistor', specs: m.parts[1]!.specs });
  });

  it('names a Category or Specs cell it cannot use', () => {
    const r = importBom('| Refdes | Value | MPN | Category | Specs |\n|---|---|---|---|---|\n| R1 | 10k | M | capacitor | colour blue · resistance 10k |\n');
    expect(r.manifest!.parts[0]).toMatchObject({ category: 'resistor', specs: { resistance: '10k' } });
    expect(r.notes).toEqual(expect.arrayContaining([expect.stringMatching(/Category column "capacitor".*read as resistor/), expect.stringMatching(/"colour blue" in the Specs column was not read/)]));
  });

  it('says nothing of a category it has no better reading for, or of alternates it did read', () => {
    const t = '| Refdes | Value | MPN | Category | Alternates |\n|---|---|---|---|---|\n';
    expect(importBom(`${t}| XX1 | a | M | gizmo | |\n`).notes.join()).not.toMatch(/read as/);
    const { manifest, notes } = importBom(renderManifest(parse([{ ...R1, singleSource: 'only one' }])));
    expect(manifest!.parts[0]!.singleSource).toBe('only one');
    expect(notes.join()).not.toMatch(/alternates text/);
  });

  it('names only version 1 entries that had unread keys', () => {
    expect(unreadV1Keys(JSON.stringify({ version: 1, parts: [{ ref: 'R1', value: '1k' }, { ref: 'R2', value: '1k', dnp: true }] }))).toEqual([expect.stringMatching(/^R2: "dnp" was never read/)]);
  });

  it('upgrading version 1 blanks a placeholder footprint, cleans the MPN, and names keys it drops', async () => {
    const v1 = { version: 1, parts: [{ ref: 'U1', value: 'X', mpn: '`AB1` (UNVERIFIED)', footprint: '-', manufacturer: 'Acme', dnp: true }] };
    const up = upgradeManifest(parse(v1.parts, 1));
    expect(up.errors).toEqual([]);
    expect(up.manifest!.parts[0]).toMatchObject({ mpn: 'AB1' });
    expect(up.manifest!.parts[0]).not.toHaveProperty('footprint');
    expect(up.manifest!.parts[0]!.verified).not.toBe(true);
    const root = await repo({ 'parts.intent.json': JSON.stringify(v1) });
    const { notes } = await runPartsImport({ repoRoot: root, dryRun: true });
    expect(notes).toEqual(expect.arrayContaining([expect.stringMatching(/^U1: its footprint is a placeholder/), expect.stringMatching(/^U1: "manufacturer", "dnp" were never read in version 1/)]));
  });
});

describe('messages name the file to edit', () => {
  it('a version 2 export points at the manifest, never at BOM.md', async () => {
    const parts = [{ ref: 'R1', value: '10k', package: '0603', suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }], verified: true }, { ref: 'U1', value: 'X', verified: true }];
    const m = parse(parts);
    const root = await repo({ 'parts.intent.json': flatJson({ version: 2, parts }), 'BOM.md': renderManifest(m) });
    for (const supplier of ['jlcpcb', 'digikey'] as const) {
      const w = (await runExportBom({ repoRoot: root, supplier, boards: 1, spares: 10, includeUnverified: false, allowIncomplete: true })).warnings.join('\n');
      expect(w).toContain('parts.intent.json');
      expect(w).not.toContain('BOM.md');
    }
  });

  it('an edited LCSC cell is reported on its refdes', async () => {
    const m = parse([R1]);
    const root = await repo({ 'parts.intent.json': flatJson({ version: 2, parts: [R1] }), 'BOM.md': renderManifest(parseManifest(flatJson({ version: 2, parts: [R1] })).manifest!).replace('C98220', 'C1') });
    expect(m.parts).toHaveLength(1);
    const edited = await repo({ 'parts.intent.json': flatJson({ version: 2, parts: [R1] }), 'BOM.md': renderManifest(m).replace('| 10k |', '| 22k |') });
    expect((await manifestDrift(path.join(edited, 'docs'))).map((f) => f.claim)).toEqual(['R1 value 22k']); // once, by its value
    expect(await manifestDrift(path.join(root, 'docs'))).toEqual([{ doc: 'BOM.md', claim: 'R1 row as edited', actual: 'R1 has other data in parts.intent.json; edit it there and render again' }]);
    await writeFile(path.join(root, 'docs', 'BOM.md'), `${(await readFile(path.join(root, 'docs', 'BOM.md'), 'utf8')).replace('| C1 |', '| C98220 |')}\nnote\n`);
    expect((await manifestDrift(path.join(root, 'docs')))[0]!.actual).toMatch(/outside the table/);
  });

  it('a version 1 render keeps its own message', async () => {
    const parts = [{ ref: 'R1', value: '10k', mpn: 'M', footprint: 'x:y', rationale: 'why' }];
    const root = await repo({ 'parts.intent.json': JSON.stringify({ version: 1, parts }), 'BOM.md': renderManifest(parse(parts, 1)).replace('why', 'because') });
    const found = await manifestDrift(path.join(root, 'docs'));
    expect(found).toHaveLength(1);
    expect(found[0]!.claim).toBe('is its manifest render');
  });
});
