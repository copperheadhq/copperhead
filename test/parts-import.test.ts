import { describe, it, expect, afterEach } from 'vitest';
import { chmod, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import { expandRefs, importBom, upgradeManifest, finish } from '../src/kicad/parts/import.js';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { buildExport, parseBom, SUPPLIERS, type BomRow } from '../src/kicad/bom-export.js';
import { runPartsImport, runPartsRender, runPartsCheck } from '../src/commands/parts.js';
import { runExportBom } from '../src/commands/export.js';
import { checkDrift } from '../src/memory/drift.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs, design D6: BOM.md (or a version 1 manifest)
// becomes a version 2 manifest without guessing, and without changing what
// any supplier export orders.

/** Every supplier CSV, both unverified modes, from rows: the equality the import promises. */
function allCsvs(rows: BomRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of SUPPLIERS) for (const u of [false, true]) out[`${s}/${u}`] = buildExport(rows, s, { boards: 2, spares: 10, includeUnverified: u }).csv;
  return out;
}

function imported(md: string): PartsManifest {
  const r = importBom(md);
  if (!r.manifest) throw new Error(r.errors.join('; '));
  return r.manifest;
}

/** Grouped refdes rows expanded, as the import reads them (the one allowed difference). */
function expandedLegacy(md: string): BomRow[] {
  return parseBom(md).flatMap((row) => {
    const e = expandRefs(row.refdes);
    return 'refs' in e ? e.refs.map((refdes) => ({ ...row, refdes })) : [row];
  });
}

describe('expandRefs', () => {
  it.each([
    ['R1', ['R1']],
    ['R12A', ['R12A']],
    ['R1, R2', ['R1', 'R2']],
    ['R1/R2', ['R1', 'R2']],
    ['R1 R2', ['R1', 'R2']],
    ['C5-C8', ['C5', 'C6', 'C7', 'C8']],
    ['C5-8', ['C5', 'C6', 'C7', 'C8']],
    ['C5..C7', ['C5', 'C6', 'C7']],
    ['C5–C6', ['C5', 'C6']],
    ['C5 - C6', ['C5', 'C6']],
    ['SW3..SW5, D1', ['SW3', 'SW4', 'SW5', 'D1']],
    ['`R1`', ['R1']],
  ])('%j names %j', (cell, refs) => {
    expect(expandRefs(cell)).toEqual({ refs });
  });

  it.each([
    ['C5-D8', /spans two prefixes/],
    ['C8-C5', /runs backwards/],
    ['C1-C9999', /names 9999 parts/],
    ['5R', /not a refdes/],
    ['R-1', /not a refdes/],
    ['', /empty/],
  ])('%j is refused (%s)', (cell, re) => {
    const r = expandRefs(cell);
    expect('error' in r && r.error).toMatch(re);
  });
});

/** BOMs as people write them, including the #579 decoration cases. Each must import, and order the same. */
const CORPUS: Record<string, string> = {
  'export fixture (UNVERIFIED placeholder and rationale flag)': `| Refdes | Value | Footprint | MPN | Manufacturer | LCSC | Rationale |
|---|---|---|---|---|---|---|
| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C25804 | pullup, verified against datasheet |
| R2 | 1k | Resistor_SMD:R_0603_1608Metric | UNVERIFIED | | | placeholder, no MPN chosen yet |
| U1 | ESP32-S3-MINI | RF_Module:ESP32-S3-MINI-1 | ESP32-S3-MINI-1-N8 | Espressif | C2913202 | UNVERIFIED: datasheet not yet checked |
`,
  '#579 decorated cells': `| Refdes | Value | Footprint | MPN | LCSC |
|---|---|---|---|---|
| C1 | 10uF | \`Capacitor_SMD:C_0805_2012Metric\` | \`CL21A106KAYNNNE\` | [C15850](https://lcsc.com/product-detail/C15850.html) |
| C2 | 10uF | Capacitor_SMD:C_0805_2012Metric | **CL21A106KAYNNNE** | C15850 (basic) |
| C3 | 10uF | Capacitor_SMD:C_0805_2012Metric | cl21a106kaynnne | \`c15850\` |
| C4 | 10uF | Capacitor_SMD:C_0805_2012Metric | GRM21BR61E106KA73L | N/A |
| C5 | 10uF | Capacitor_SMD:C_0805_2012Metric | GRM21BR61E106KA73L | — |
| C6 | 1uF | Capacitor_SMD:C_0603_1608Metric | TBD | C15849 |
| C7 | 1uF | Capacitor_SMD:C_0603_1608Metric | N/A | |
`,
  'header aliases and reordered columns': `| Designator | Comment | Mfr | Mfr Part Number | LCSC Part # | Package |
|---|---|---|---|---|---|
| R1 | 10k | Yageo | RC0603FR-0710KL | C25804 | Resistor_SMD:R_0603_1608Metric |
| D1 | BAT54 | Nexperia | BAT54,215 | C21302 | Diode_SMD:D_SOT-23 |
`,
  'grouped refdes, off-board and no-part rows': `| Refdes | Value | Footprint | MPN | Manufacturer |
|---|---|---|---|---|
| C5-C8 | 100nF | Capacitor_SMD:C_0402_1005Metric | GRM155R71C104KA88D | Murata |
| R1, R2 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo |
| BT1 | 500mAh Li-Po | (off-board) | LP503035 | PKCell |
| H1 | MountingHole | MountingHole:MountingHole_3.2mm_M3 | (no part) | |
`,
  'two tables, a supporting table, and prose': `# BOM

Some notes about sourcing.

| Refdes | Value | Footprint | MPN |
|---|---|---|---|
| U1 | LM1117-3.3 | Package_TO_SOT_SMD:SOT-223-3_TabPin2 | LM1117MPX-3.3/NOPB |

## Connectors

| Ref | Value | Footprint | MPN | Notes |
|---|---|---|---|---|
| J1 | USB_C | Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A | USB4105-GF-A | power in |

## Cost

| Item | Cost |
|---|---|
| total | $4 |
`,
  'distributor columns': `| Refdes | Value | Footprint | MPN | Manufacturer | DigiKey | Mouser |
|---|---|---|---|---|---|---|
| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | 311-10.0KHRCT-ND | 603-RC0603FR-0710KL |
`,
};

describe('importBom: orders exactly what BOM.md ordered', () => {
  it.each(Object.entries(CORPUS))('%s', (_name, md) => {
    const r = importBom(md);
    expect(r.errors).toEqual([]);
    const m = r.manifest!;
    expect(m.version).toBe(2);
    // recomputed here, independent of the import's own self-check
    expect(allCsvs(manifestRows(m))).toEqual(allCsvs(expandedLegacy(md)));
    // the render reads back as the same parts
    expect(allCsvs(parseBom(renderManifest(m)))).toEqual(allCsvs(manifestRows(m)));
    // and the JSON written is the manifest
    expect(parseManifest(r.json!).manifest).toEqual(m);
  });
});

describe('importBom: what it reads', () => {
  it('reads decorated cells as the plain part, and LCSC numbers normalized', () => {
    const parts = imported(CORPUS['#579 decorated cells']!).parts;
    const by = new Map(parts.map((p) => [p.ref, p]));
    expect(by.get('C1')).toMatchObject({ mpn: 'CL21A106KAYNNNE', footprint: 'Capacitor_SMD:C_0805_2012Metric', suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }] });
    expect(by.get('C2')).toMatchObject({ mpn: 'CL21A106KAYNNNE', suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }] });
    expect(by.get('C3')!.suppliers).toEqual([{ supplier: 'lcsc', partNumber: 'C15850' }]);
    // placeholders are no data: no LCSC, no MPN
    expect(by.get('C4')!.suppliers).toBeUndefined();
    expect(by.get('C5')!.suppliers).toBeUndefined();
    expect(by.get('C6')!.mpn).toBeUndefined();
    expect(by.get('C7')!.mpn).toBeUndefined();
  });

  it('keeps the UNVERIFIED reading of the old export (MPN cell or a note anywhere in the row)', () => {
    const by = new Map(imported(CORPUS['export fixture (UNVERIFIED placeholder and rationale flag)']!).parts.map((p) => [p.ref, p]));
    expect(by.get('R1')!.verified).toBe(true);
    expect(by.get('R2')!.verified).toBeUndefined();
    expect(by.get('U1')!.verified).toBeUndefined();
    expect(by.get('U1')!.rationale).toBe('UNVERIFIED: datasheet not yet checked');
  });

  it('splits grouped rows one entry per refdes, and says so', () => {
    const r = importBom(CORPUS['grouped refdes, off-board and no-part rows']!);
    expect(r.manifest!.parts.map((p) => p.ref)).toEqual(['BT1', 'C5', 'C6', 'C7', 'C8', 'H1', 'R1', 'R2']);
    expect(r.notes).toContain('row "C5-C8" was split into C5, C6, C7, C8, one entry each; the old DigiKey and Mouser files counted the row as 1 part per board, the new ones count 4');
    const bt = r.manifest!.parts.find((p) => p.ref === 'BT1')!;
    expect(bt).toMatchObject({ offBoard: true, mpn: 'LP503035' });
    expect(bt.footprint).toBeUndefined();
    expect(r.manifest!.parts.find((p) => p.ref === 'H1')).toMatchObject({ noPart: true });
  });

  it('reads parts from every parts table and ignores a supporting table', () => {
    const refs = imported(CORPUS['two tables, a supporting table, and prose']!).parts.map((p) => p.ref);
    expect(refs).toEqual(['J1', 'U1']);
    expect(imported(CORPUS['two tables, a supporting table, and prose']!).parts[0]!.rationale).toBe('power in');
  });

  it('turns DigiKey and Mouser columns into suppliers', () => {
    expect(imported(CORPUS['distributor columns']!).parts[0]!.suppliers).toEqual([
      { supplier: 'digikey', partNumber: '311-10.0KHRCT-ND' },
      { supplier: 'mouser', partNumber: '603-RC0603FR-0710KL' },
    ]);
  });

  it('infers categories only from certain prefixes', () => {
    const parts = imported(CORPUS['header aliases and reordered columns']!).parts;
    expect(parts.map((p) => p.category)).toEqual(['diode', 'resistor']);
    const r = importBom('| Refdes | Value | MPN |\n|---|---|---|\n| X1 | 16MHz | ABM8 |\n');
    expect(r.manifest!.parts[0]!.category).toBeUndefined();
    expect(r.notes).toContain('X1: prefix X does not imply a category; set "category"');
  });
});

describe('importBom: specs, without guessing', () => {
  const one = (value: string, extraCols = '', extraCells = '') =>
    importBom(`| Refdes | Value | MPN${extraCols} |\n|---|---|---${extraCols.replace(/[^|]+/g, '---')}|\n| ${value.split('§')[0]} | ${value.split('§')[1]} | X1${extraCells} |\n`);

  it('reads every rating in a passive value cell into its field, but the primary one, which is read from the value itself', () => {
    const r = one('C1§10uF 25V X7R ±10%');
    expect(r.manifest!.parts[0]!.specs).toEqual({ voltage: '25V', tolerance: '±10%', dielectric: 'X7R' });
    expect(r.notes).toEqual([]);
    expect(one('R1§4K7 1% 1/4W').manifest!.parts[0]!.specs).toEqual({ tolerance: '1%', power: '1/4W' });
  });

  it('names a token that could be two fields instead of choosing (a diode "5V")', () => {
    const r = one('D1§5V');
    expect(r.manifest!.parts[0]!.specs).toBeUndefined();
    expect(r.notes).toEqual(['D1: "5V" in value "5V" could be voltage or forwardVoltage or zenerVoltage or standoff or breakdown or clamp; left for you to place']);
  });

  it('names a token in a rated part\'s value it cannot read', () => {
    const r = one('C1§10uF 0805');
    expect(r.manifest!.parts[0]!.specs).toBeUndefined();
    expect(r.notes).toEqual(['C1: "0805" in value "10uF 0805" is not a capacitor spec; ignored']);
  });

  it('reads spec columns by field name, and leaves a field empty when a column and the value disagree', () => {
    const agree = one('C1§10uF 25V', ' | Voltage | Dielectric', ' | 25 V | NP0');
    expect(agree.manifest!.parts[0]!.specs).toEqual({ voltage: '25 V', dielectric: 'NP0' });
    const clash = one('C1§10uF 25V', ' | Voltage', ' | 50V');
    expect(clash.manifest!.parts[0]!.specs).toBeUndefined();
    expect(clash.notes).toEqual(['C1: the voltage column says voltage "50V" but value "10uF 25V" says "25V"; left empty']);
  });

  it('reads a rating with its condition as one value, and names one written without it', () => {
    const full = one('FB1§600R @ 100MHz');
    expect(full.manifest!.parts[0]!.specs).toEqual({ impedance: '600R@100MHz' });
    expect(full.notes).toEqual([]);
    const bare = one('Q1§45mΩ');
    expect(bare.manifest!.parts[0]!.specs).toBeUndefined();
    expect(bare.notes).toEqual(['Q1: "45mΩ" in value "45mΩ" is rdsOn without its condition; write specs.rdsOn like "45mΩ @ 4.5V"']);
  });

  it('reads a crystal\'s loose 12pF as its load capacitance; a field with a column of its own is read only there', () => {
    expect(one('Y1§16MHz 12pF').manifest!.parts[0]!.specs).toEqual({ loadCapacitance: '12pF' });
    expect(one('Y1§16MHz', ' | builtInCaps', ' | 15pF').manifest!.parts[0]!.specs).toEqual({ builtInCaps: '15pF' });
  });

  it('reads a bare number only as a part\'s own rating', () => {
    expect(one('R1§100').manifest!.parts[0]!.specs).toBeUndefined();
  });

  it('keeps a disputed field empty however many more readings turn up', () => {
    const r = one('C1§10uF 25V 50V', ' | Voltage', ' | 16V');
    expect(r.manifest!.parts[0]!.specs).toBeUndefined();
  });

  it('names an unreadable spec column instead of storing it', () => {
    const r = one('C1§10uF', ' | Voltage', ' | high');
    expect(r.manifest!.parts[0]!.specs).toBeUndefined();
    expect(r.notes[0]).toMatch(/C1: the voltage column "high" was not read/);
  });

  it('leaves alternates text for a person, naming it', () => {
    const r = one('C1§10uF', ' | Alternate', ' | Murata GRM21 or Samsung CL21');
    expect(r.manifest!.parts[0]!.alternates).toBeUndefined();
    expect(r.notes).toEqual(['C1: the alternates text "Murata GRM21 or Samsung CL21" was not read; add each as {"manufacturer", "mpn"}']);
  });

  it('never writes a spec that fails its own field (every imported manifest has no spec error)', () => {
    for (const md of Object.values(CORPUS)) {
      const errs = checkPartData(imported(md)).errors.map((e) => e.detail);
      expect(errs.filter((e) => /specs\./.test(e))).toEqual([]);
    }
  });
});

describe('importBom: what it may change, and says', () => {
  const table = (head: string, ...rows: string[]): string => `| ${head} |\n|${head.split('|').map(() => '---').join('|')}|\n${rows.map((r) => `| ${r} |\n`).join('')}`;

  it.each(['-', 'TBD', 'unknown', '`N/A`'])('leaves a placeholder manufacturer %j blank, with a note and no error', (m) => {
    const md = table('Refdes | Value | Footprint | MPN | Manufacturer', `R1 | 10k | R:R_0603 | RC0603 | ${m}`);
    const r = importBom(md);
    expect(r.errors).toEqual([]);
    expect(r.manifest!.parts[0]!.manufacturer).toBeUndefined();
    expect(r.notes).toEqual([`R1: manufacturer "${m}" is a placeholder; left out, so a cart line shows it blank`]);
    expect(checkPartData(r.manifest!).errors).toEqual([]);
    // the cart line is otherwise the one BOM.md gave
    const before = allCsvs(parseBom(md))['digikey/false']!;
    expect(allCsvs(manifestRows(r.manifest!))['digikey/false']).toBe(before.replace(`,${m},`, ',,'));
  });

  it.each(['-', 'TBD', 'unknown'])('leaves a placeholder footprint %j blank, with a note, rather than refusing the BOM', (fp) => {
    const md = table('Refdes | Value | Footprint | MPN', `C2 | 1uF | ${fp} | M2`);
    const r = importBom(md);
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual([`C2: footprint "${fp}" is a placeholder; left out, so the JLCPCB file shows it blank`]);
    const report = checkPartData(r.manifest!);
    expect(report.errors).toEqual([]);
    expect(report.gaps.map((g) => g.detail)).toContainEqual(expect.stringContaining('C2: no "footprint"'));
    expect(allCsvs(manifestRows(r.manifest!))['jlcpcb/false']).toBe(allCsvs(parseBom(md))['jlcpcb/false']!.replace(`,${fp},`, ',,'));
  });

  it('a board feature keeps no maker and draws no note for an empty-looking cell', () => {
    const r = importBom(table('Refdes | Value | Footprint | MPN | Manufacturer', 'H1 | hole | - | (no part) | Acme'));
    expect(r.notes).toEqual([]);
    expect(r.manifest!.parts[0]).not.toHaveProperty('manufacturer');
    expect(checkPartData(r.manifest!).errors).toEqual([]);
  });

  it('orders MPNs that differ only in spacing as one part, and says so', () => {
    const r = importBom(table('Refdes | Value | Footprint | MPN', 'R1 | 10k | R:R_0603 | RC0603 FR', 'R2 | 10k | R:R_0603 | rc0603fr', 'R3 | 10k | R:R_0603 | RC0603 FR'));
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual(['R1 "RC0603 FR" and R2 "rc0603fr" differ only in spacing: one part, now one order line']);
  });

  it('never drops a part for a hand-written DNP column: it stays ordered and is named', () => {
    const md = table('Refdes | Value | Footprint | MPN | DNP', 'R1 | 10k | R:R_0603 | RC1 | yes', 'R2 | 10k | R:R_0603 | RC2 | (dnp)', 'R3 | 10k | R:R_0603 | RC3 |');
    const r = importBom(md);
    expect(r.manifest!.parts.map((p) => p.dnp)).toEqual([undefined, undefined, undefined]);
    expect(allCsvs(manifestRows(r.manifest!))).toEqual(allCsvs(parseBom(md)));
    expect(r.notes).toEqual(['yes', '(dnp)'].map((t, i) => `R${i + 1}: the DNP column "${t}" was not read and the part is still ordered; set "dnp": true if it is not fitted`));
  });

  it('says nothing about what it did read, or about a board feature', () => {
    const md = table('Refdes | Value | Footprint | MPN | Manufacturer | Voltage | DNP', 'C1 | 10uF | C:C_0603 | M1 | Murata | - |', 'X1 | logo | L:Logo | (no part) | - | | yes', 'C2 | 1uF | | M2 | TDK | unknown |');
    const r = importBom(md);
    expect(r.notes).toEqual([]);
    expect(r.manifest!.parts.map((p) => [p.ref, p.manufacturer, p.footprint])).toEqual([['C1', 'Murata', 'C:C_0603'], ['C2', 'TDK', undefined], ['X1', undefined, 'L:Logo']]);
  });

  it('reads a temperature column, and names one it cannot read', () => {
    const r = importBom(table('Refdes | Value | MPN | Operating Temperature', 'U1 | A | A1 | -40~85℃', 'U2 | B | B1 | automotive', 'U3 | C | C1 | -'));
    expect(r.manifest!.parts.map((p) => p.tempRange)).toEqual(['-40~85℃', undefined, undefined]);
    expect(r.notes).toEqual([expect.stringMatching(/^U2: the temperature column "automotive" was not read/)]);
  });

  it('keeps DNP and the temperature through a version 2 render and back', () => {
    const m = parseManifest(flatJson({ version: 2, parts: [{ ref: 'R1', value: '10k', mpn: 'RC1', verified: true, dnp: true }, { ref: 'R2', value: '10k', mpn: 'RC1', verified: true }] })).manifest!;
    const back = importBom(renderManifest(m)).manifest!;
    expect(back.parts.map((p) => p.dnp)).toEqual([true, undefined]);
    expect(importBom(renderManifest(m)).notes).toEqual([]);
  });

  it('upgrades a version 1 placeholder MPN to no MPN', () => {
    const v1 = parseManifest(flatJson({ version: 1, parts: [{ ref: 'R1', value: '10k', mpn: 'TBD' }] })).manifest!;
    const r = upgradeManifest(v1);
    expect(r.errors).toEqual([]);
    expect(r.manifest!.parts[0]!.mpn).toBeUndefined();
    expect(checkPartData(r.manifest!).errors).toEqual([]);
  });
});

describe('importBom: stops rather than writing a wrong manifest', () => {
  it('stops on a refdes in two rows', () => {
    const r = importBom('| Refdes | Value |\n|---|---|\n| R1 | 10k |\n| R1, R2 | 1k |\n');
    expect(r.manifest).toBeNull();
    expect(r.json).toBeNull();
    expect(r.errors).toEqual(['R1 appears in two rows ("R1" and "R1, R2"); a part has one row']);
  });

  it('stops on a Refdes cell it cannot read', () => {
    const r = importBom('| Refdes | Value |\n|---|---|\n| C5-D8 | 1uF |\n| R1 | 1k |\n');
    expect(r.manifest).toBeNull();
    expect(r.errors).toEqual(['row "C5-D8": "C5-D8" spans two prefixes']);
  });

  it('stops on a BOM.md with no parts table', () => {
    expect(importBom('# BOM\n\nnothing yet\n').errors).toEqual(['BOM.md has no parts table (a table with a Refdes column)']);
  });

  it('the self-check refuses a candidate that would order differently', () => {
    const md = CORPUS['export fixture (UNVERIFIED placeholder and rationale flag)']!;
    const good = JSON.parse(importBom(md).json!);
    const tampered = structuredClone(good);
    tampered.components['RC0603FR-0710KL'].mpn = 'RC0603JR-0710KL';
    const r = finish(tampered, parseBom(md), [], []);
    expect(r.manifest).toBeNull();
    expect(r.errors[0]).toMatch(/would change the jlcpcb export|would change the digikey export/);
    expect(r.errors[0]).toMatch(/line 2: was ".*RC0603FR-0710KL.*", would be ".*RC0603JR-0710KL/);
    expect(finish(good, parseBom(md), [], []).errors).toEqual([]);
  });

  it('refuses a candidate that is not a manifest, naming why', () => {
    const r = finish({ version: 2, parts: [{ ref: 'R1' }] }, [], [], []);
    expect(r.manifest).toBeNull();
    expect(r.errors).toEqual([expect.stringMatching(/the imported manifest does not parse: R1: "value" must be a string/)]);
  });
});

describe('upgradeManifest (version 1 → 2)', () => {
  const V1 = parseManifest(
    JSON.stringify({
      version: 1,
      parts: [
        { ref: 'R1', value: '10k', package: '0603', group: 'MCU', mpn: 'RC0603FR-0710KL', verified: true, rationale: 'pullup' },
        { ref: 'C1', value: '100nF', package: '0402', group: 'MCU', mpn: 'GRM155R71C104KA88D', verified: true, rationale: 'UNVERIFIED rating' },
        { ref: 'U1', value: 'MCU8', libId: 'L:MCU8', footprint: 'Package_SO:SOIC-8', mpn: 'MCU8-SOIC', group: 'MCU' },
        { ref: 'H1', value: 'M3', footprint: 'MountingHole:MountingHole_3.2mm_M3', noPart: true, group: 'MCU' },
      ],
      substitutions: [{ ref: 'U1', wanted: 'DRV8701', chosen: 'MCU8', reason: 'no symbol' }],
    }),
  ).manifest!;

  it('keeps every version 1 field and the substitutions, and adds categories and specs', () => {
    const r = upgradeManifest(V1);
    expect(r.errors).toEqual([]);
    const m = r.manifest!;
    expect(m.version).toBe(2);
    expect(m.substitutions).toEqual(V1.substitutions);
    expect(m.parts.map((p) => p.ref)).toEqual(['C1', 'H1', 'R1', 'U1']);
    expect(m.parts[2]).toMatchObject({ ref: 'R1', package: '0603', group: 'MCU', rationale: 'pullup', category: 'resistor', verified: true });
    expect(m.parts[2]!.specs).toBeUndefined(); // its value says 10k
    expect(m.parts[3]).toMatchObject({ libId: 'L:MCU8', footprint: 'Package_SO:SOIC-8', category: 'ic' });
    expect(m.parts[1]).toMatchObject({ ref: 'H1', noPart: true });
  });

  it('names a part whose prefix does not imply a category, but not a board feature', () => {
    const v1 = parseManifest(flatJson({ version: 1, parts: [{ ref: 'R1', value: '10k' }, { ref: 'X1', value: '16MHz' }, { ref: 'X2', value: 'logo', noPart: true }] })).manifest!;
    expect(upgradeManifest(v1).notes).toEqual(['X1: prefix X does not imply a category; set "category"']);
  });

  it('takes a missing symbol id from the schematic, and keeps one the entry states', () => {
    const libIds = new Map([['R1', 'Device:R_Small'], ['U1', 'fixture:OTHER'], ['C1', 'Device:C_Small']]);
    const m = upgradeManifest(V1, libIds).manifest!;
    expect(m.parts.find((p) => p.ref === 'R1')!.libId).toBe('Device:R_Small');
    expect(m.parts.find((p) => p.ref === 'U1')!.libId).toBe('L:MCU8');
    const off = parseManifest(flatJson({ version: 1, parts: [{ ref: 'BT1', value: 'CR2032', offBoard: true }] })).manifest!;
    expect(upgradeManifest(off, new Map([['BT1', 'Device:Battery']])).manifest!.parts[0]!.libId).toBeUndefined();
  });

  it('reads a test point with no part number as a pad, with nothing to buy and no gap', () => {
    const v1 = parseManifest(JSON.stringify({ version: 1, parts: [{ ref: 'TP1', package: '1.5mm', value: 'TP' }] })).manifest!;
    const r = upgradeManifest(v1);
    expect(r.errors).toEqual([]);
    expect(r.manifest!.parts[0]).toMatchObject({ ref: 'TP1', noPart: true });
    expect(r.manifest!.parts[0]!.component).toBeUndefined();
    expect(r.notes).toEqual(['TP1: a test point with no part number is read as a pad, with nothing to buy ("noPart")']);
    const report = checkPartData(r.manifest!);
    expect([report.errors, report.gaps]).toEqual([[], []]);
  });

  it('keeps the old export\'s reading of an UNVERIFIED note, so the orders do not change', () => {
    const m = upgradeManifest(V1).manifest!;
    expect(m.parts[0]!.verified).toBeUndefined();
    expect(allCsvs(manifestRows(m))).toEqual(allCsvs(manifestRows(V1)));
  });
});

describe('parts commands end to end', () => {
  let cleanup: (() => Promise<void>) | null = null;
  afterEach(async () => {
    if (cleanup) await cleanup();
    cleanup = null;
  });
  async function repo(bom?: string): Promise<string> {
    const t = await tempFixtureRepo();
    cleanup = t.cleanup;
    await runInit({ repoRoot: t.repo, installHooks: false });
    if (bom) await writeFile(path.join(t.repo, 'docs', 'BOM.md'), bom);
    return t.repo;
  }
  const FIXTURE = CORPUS['export fixture (UNVERIFIED placeholder and rationale flag)']!;
  const exportAll = async (r: string) => {
    const out: Record<string, string> = {};
    for (const supplier of SUPPLIERS) out[supplier] = (await runExportBom({ repoRoot: r, supplier, boards: 1, spares: 10, includeUnverified: false, allowIncomplete: true })).csv;
    return out;
  };

  it('keeps its backups out of git, so a later run\'s commit does not sweep them in', async () => {
    const r = await repo(FIXTURE);
    await execa('git', ['add', '-A'], { cwd: r });
    await execa('git', ['commit', '-q', '-m', 'bom'], { cwd: r });
    const res = await runPartsImport({ repoRoot: r });
    expect(res.backups).toHaveLength(1);
    expect(await readFile(path.join(r, '.copperhead', 'backups', '.gitignore'), 'utf8')).toBe('*\n');
    const { stdout } = await execa('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: r });
    expect(stdout).not.toMatch(/\.copperhead\/backups/);
  });

  it.skipIf(process.getuid?.() === 0)('a failed write leaves the old files and names the backups', async () => {
    const r = await repo(FIXTURE);
    const docs = path.join(r, 'docs');
    const before = await readFile(path.join(docs, 'BOM.md'), 'utf8');
    await chmod(docs, 0o555); // the docs directory cannot take a new file
    try {
      await expect(runPartsImport({ repoRoot: r })).rejects.toThrow(/could not write docs\/parts\.intent\.json and docs\/BOM\.md \(.+\); the files it was replacing are kept at \.copperhead\/backups\/[^/]+\/BOM\.md/);
    } finally {
      await chmod(docs, 0o755);
    }
    expect(await readFile(path.join(docs, 'BOM.md'), 'utf8')).toBe(before);
    expect(existsSync(path.join(docs, 'parts.intent.json'))).toBe(false);
    expect((await readdir(docs)).filter((f) => f.endsWith('.copperhead-tmp'))).toEqual([]);
  });

  it('imports BOM.md: writes the manifest and its render, backs up the original, and orders the same', async () => {
    const r = await repo(FIXTURE);
    const before = await exportAll(r);
    const res = await runPartsImport({ repoRoot: r });
    expect(res).toMatchObject({ source: 'bom-md', written: true, parts: 3 });
    expect(res.backups).toHaveLength(1);
    expect(await readFile(path.join(r, res.backups[0]!), 'utf8')).toBe(FIXTURE);
    const manifestText = await readFile(path.join(r, 'docs', 'parts.intent.json'), 'utf8');
    expect(manifestText).toBe(res.json);
    expect(await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8')).toBe(renderManifest(parseManifest(manifestText).manifest!));
    // drift-clean against the schematic, and the same orders
    expect(await checkDrift(r, 'docs', 'hardware/open-key.kicad_sch')).toEqual([]);
    expect(await exportAll(r)).toEqual(before);
  });

  it('imports the BOM.md init scaffolds (UNVERIFIED placeholders, prose above the table)', async () => {
    const r = await repo();
    const original = await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8');
    const res = await runPartsImport({ repoRoot: r });
    expect(res.parts).toBe(3);
    expect(await readFile(path.join(r, res.backups[0]!), 'utf8')).toBe(original);
    expect(await checkDrift(r, 'docs', 'hardware/open-key.kicad_sch')).toEqual([]);
  });

  it('--dry-run writes nothing', async () => {
    const r = await repo(FIXTURE);
    const res = await runPartsImport({ repoRoot: r, dryRun: true });
    expect(res.written).toBe(false);
    expect(res.json).toContain('"version": 2');
    expect(existsSync(path.join(r, 'docs', 'parts.intent.json'))).toBe(false);
    expect(await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8')).toBe(FIXTURE);
    expect(existsSync(path.join(r, '.copperhead', 'backups'))).toBe(false);
  });

  it('refuses to replace a version 2 manifest without --force, and rebuilds it with --force', async () => {
    const r = await repo(FIXTURE);
    await runPartsImport({ repoRoot: r });
    await expect(runPartsImport({ repoRoot: r })).rejects.toThrow(/already version 2; edit it directly/);
    const forced = await runPartsImport({ repoRoot: r, force: true });
    expect(forced.written).toBe(true);
    expect(forced.backups.map((b) => path.basename(b)).sort()).toEqual(['BOM.md', 'parts.intent.json']);
  });

  it('refuses an unreadable manifest without --force, and writes nothing when the BOM cannot be imported', async () => {
    const r = await repo(FIXTURE);
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), '{oops');
    await expect(runPartsImport({ repoRoot: r })).rejects.toThrow(/exists but is not a valid parts manifest/);
    await writeFile(path.join(r, 'docs', 'BOM.md'), '| Refdes | Value |\n|---|---|\n| R1 | 1k |\n| R1 | 2k |\n');
    await expect(runPartsImport({ repoRoot: r, force: true })).rejects.toThrow(/nothing was written; the import stopped on 1 problem/);
    expect(await readFile(path.join(r, 'docs', 'parts.intent.json'), 'utf8')).toBe('{oops');
  });

  it('upgrades a version 1 manifest in place', async () => {
    const r = await repo();
    const v1 = { version: 1, parts: [{ ref: 'R1', value: '10k', footprint: 'Resistor_SMD:R_0603_1608Metric', mpn: 'RC0603FR-0710KL', verified: true }, { ref: 'R2', value: '1k', footprint: 'Resistor_SMD:R_0603_1608Metric' }, { ref: 'U1', value: 'ESP32-S3-MINI', footprint: 'RF_Module:ESP32-S3-MINI-1', mpn: 'ESP32-S3-MINI-1-N8' }] };
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), JSON.stringify(v1));
    await runPartsRender(r);
    const before = await exportAll(r);
    const res = await runPartsImport({ repoRoot: r });
    expect(res.source).toBe('manifest-v1');
    expect(JSON.parse(await readFile(path.join(r, 'docs', 'parts.intent.json'), 'utf8')).version).toBe(2);
    expect(await exportAll(r)).toEqual(before);
  });

  it('upgrading a version 1 manifest reads each missing symbol id from the schematic, as the BOM.md import does', async () => {
    const r = await repo();
    const v1 = { version: 1, parts: [{ ref: 'U1', value: 'ESP32-S3-MINI', footprint: 'RF_Module:ESP32-S3-MINI-1', mpn: 'ESP32-S3-MINI-1-N8' }] };
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), JSON.stringify(v1));
    await runPartsImport({ repoRoot: r });
    const m = JSON.parse(await readFile(path.join(r, 'docs', 'parts.intent.json'), 'utf8'));
    expect(m.parts.find((p: { ref: string }) => p.ref === 'U1').libId).toBe('fixture:ESP32-S3-MINI');
  });

  it('parts render: refuses without a manifest, leaves an up-to-date BOM.md alone, backs up a hand edit', async () => {
    const r = await repo(FIXTURE);
    await expect(runPartsRender(r)).rejects.toThrow(/no docs\/parts\.intent\.json; run `copperhead parts import`/);
    await runPartsImport({ repoRoot: r });
    expect(await runPartsRender(r)).toMatchObject({ changed: false, backups: [] });
    const bom = path.join(r, 'docs', 'BOM.md');
    const rendered = await readFile(bom, 'utf8');
    await writeFile(bom, rendered.replace('Yageo', 'Yageo Corp'));
    const res = await runPartsRender(r);
    expect(res.changed).toBe(true);
    expect(await readFile(bom, 'utf8')).toBe(rendered);
    expect(await readFile(path.join(r, res.backups[0]!), 'utf8')).toContain('Yageo Corp');
    expect((await readdir(path.join(r, '.copperhead', 'backups'))).length).toBeGreaterThanOrEqual(2);
  });

  it('says there is no BOM.md to import, and renders a missing BOM.md with nothing to back up', async () => {
    const r = await repo(FIXTURE);
    const bom = path.join(r, 'docs', 'BOM.md');
    await rm(bom);
    await expect(runPartsImport({ repoRoot: r })).rejects.toThrow(/no docs\/BOM\.md to import/);
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), JSON.stringify({ version: 1, parts: [{ ref: 'R1', value: '10k' }] }));
    expect(await runPartsRender(r)).toMatchObject({ changed: true, backups: [] });
    expect(existsSync(bom)).toBe(true);
    expect(existsSync(path.join(r, '.copperhead', 'backups'))).toBe(false);
  });

  it('parts render refuses a broken manifest and leaves BOM.md alone', async () => {
    const r = await repo(FIXTURE);
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), '{oops');
    await expect(runPartsRender(r)).rejects.toThrow(/not a valid parts manifest.*nothing was rendered/);
    expect(await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8')).toBe(FIXTURE);
  });

  it('parts check: absent, invalid, version 1, and version 2 with gaps', async () => {
    const r = await repo(FIXTURE);
    expect(await runPartsCheck(r)).toMatchObject({ ok: false, state: 'absent' });
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), '[]');
    expect(await runPartsCheck(r)).toMatchObject({ ok: false, state: 'invalid', shapeFindings: [expect.objectContaining({ detail: expect.stringMatching(/must be a JSON object/) })] });
    await writeFile(path.join(r, 'docs', 'parts.intent.json'), JSON.stringify({ version: 1, parts: [{ ref: 'R1', value: '10k' }] }));
    expect(await runPartsCheck(r)).toMatchObject({ ok: true, state: 'ok', version: 1, gaps: [] });
    await runPartsImport({ repoRoot: r });
    const v2 = await runPartsCheck(r);
    expect(v2).toMatchObject({ ok: false, version: 2 });
    expect(v2.gaps.length).toBeGreaterThan(0);
    expect(v2.errors).toEqual([]);
  });
});
