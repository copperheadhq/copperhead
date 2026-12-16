import { describe, it, expect, afterEach } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  parseBom,
  buildExport,
  orderQuantity,
  isPassiveFootprint,
  isSupplier,
} from '../src/kicad/bom-export.js';
import { runExportBom, ExportError, parseBoards, parseSpares, parseSupplier } from '../src/commands/export.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

// A BOM that is drift-clean against the open-key fixture schematic (R1 10k, R2
// 1k, U1 ESP32-S3-MINI) and exercises every classification: R1 verified with an
// MPN, R2 with no MPN (the init/scaffold UNVERIFIED placeholder), U1 with a real
// MPN but flagged UNVERIFIED in its rationale.
const FIXTURE_BOM = `# Bill of Materials

| Refdes | Value | Footprint | MPN | Manufacturer | LCSC | Rationale |
|---|---|---|---|---|---|---|
| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C25804 | pullup, verified against datasheet |
| R2 | 1k | Resistor_SMD:R_0603_1608Metric | UNVERIFIED | | | placeholder, no MPN chosen yet |
| U1 | ESP32-S3-MINI | RF_Module:ESP32-S3-MINI-1 | ESP32-S3-MINI-1-N8 | Espressif | C2913202 | UNVERIFIED: datasheet not yet checked |
`;

const HEAD = '| Refdes | Value | Footprint | MPN | LCSC |\n|---|---|---|---|---|\n';
const OPTS = { boards: 1, spares: 10, includeUnverified: false };
const jlc = (body: string) => buildExport(parseBom(HEAD + body), 'jlcpcb', OPTS);
const CSV_HEAD = 'Comment,Designator,Footprint,LCSC Part #\n';

describe('BOM parsing (supplier-bom-export)', () => {
  it('maps columns by header, tolerating extra and reordered columns', () => {
    const rows = parseBom(FIXTURE_BOM);
    expect(rows.map((r) => r.refdes)).toEqual(['R1', 'R2', 'U1']);
    const r1 = rows[0]!;
    expect(r1).toMatchObject({
      value: '10k',
      footprint: 'Resistor_SMD:R_0603_1608Metric',
      mpn: 'RC0603FR-0710KL',
      manufacturer: 'Yageo',
      lcsc: 'C25804',
      unverified: false,
      hasMpn: true,
    });
  });

  it('treats the UNVERIFIED MPN placeholder as missing, and the token anywhere as a flag', () => {
    const rows = parseBom(FIXTURE_BOM);
    // R2: MPN column is the placeholder → no orderable MPN, and flagged.
    expect(rows[1]).toMatchObject({ hasMpn: false, unverified: true });
    // U1: real MPN, but UNVERIFIED appears in the rationale → flagged, has MPN.
    expect(rows[2]).toMatchObject({ hasMpn: true, unverified: true });
  });

  it('returns no rows when there is no Refdes-headed table', () => {
    expect(parseBom('# nothing here\n\njust prose\n')).toEqual([]);
  });

  it('reads only Refdes-headed tables: a supporting table under the parts is not parts', () => {
    const md = `${FIXTURE_BOM}\n## Cost\n\n| Line | Each | Total |\n|---|---|---|\n| Passives | 0.01 | 0.02 |\n\n## More parts\n\n| Refdes | Value | MPN |\n|---|---|---|\n| C1 | 100n | CL10B104KB8NNNC |\n`;
    expect(parseBom(md).map((r) => r.refdes)).toEqual(['R1', 'R2', 'U1', 'C1']);
  });

  it('strips the verification annotation from the orderable MPN, wherever it sits', () => {
    const md = '| Refdes | Value | MPN |\n|---|---|---|\n| U1 | X | ABC-123 (UNVERIFIED) |\n| U2 | Y | UNVERIFIED DEF-456 |\n| U3 | Z | (UNVERIFIED) |\n';
    const [u1, u2, u3] = parseBom(md);
    expect(u1).toMatchObject({ mpn: 'ABC-123', hasMpn: true, unverified: true });
    expect(u2).toMatchObject({ mpn: 'DEF-456', hasMpn: true, unverified: true });
    expect(u3).toMatchObject({ mpn: '', hasMpn: false, unverified: true });
  });
});

describe('quantity arithmetic (supplier-bom-export)', () => {
  it('applies the spares percentage (spec: 4/board, 10 boards, 10% → 44)', () => {
    expect(orderQuantity(4, 10, 10, false)).toBe(44);
  });

  it('applies the passive minimum (spec: 1/board, 1 board, 10% → 3)', () => {
    expect(orderQuantity(1, 1, 10, true)).toBe(3);
  });

  it('the passive minimum only raises, never lowers', () => {
    // 100/board, 1 board, 10% → 110 spares dominates the +2 floor.
    expect(orderQuantity(100, 1, 10, true)).toBe(110);
  });

  it('non-passive lines get percentage spares with no floor', () => {
    expect(orderQuantity(1, 1, 10, false)).toBe(2);
    expect(orderQuantity(1, 5, 10, false)).toBe(6);
  });

  it('classifies passive footprints by the R_/C_/L_ prefix after the library colon', () => {
    expect(isPassiveFootprint('Resistor_SMD:R_0603_1608Metric')).toBe(true);
    expect(isPassiveFootprint('Capacitor_SMD:C_0402_1005Metric')).toBe(true);
    expect(isPassiveFootprint('Inductor_SMD:L_0805_2012Metric')).toBe(true);
    expect(isPassiveFootprint('R_0603')).toBe(true); // bare, no library
    expect(isPassiveFootprint('RF_Module:ESP32-S3-MINI-1')).toBe(false);
  });
});

describe('supplier format emitters (golden, supplier-bom-export)', () => {
  const rows = parseBom(FIXTURE_BOM);

  it('JLCPCB assembly CSV: Comment/Designator/Footprint/LCSC, verified rows only', () => {
    const { csv } = buildExport(rows, 'jlcpcb', { boards: 1, spares: 10, includeUnverified: false });
    expect(csv).toBe(
      'Comment,Designator,Footprint,LCSC Part #\n' +
        '10k,R1,Resistor_SMD:R_0603_1608Metric,C25804\n',
    );
  });

  it('JLCPCB groups multiple designators sharing value+footprint+LCSC onto one line', () => {
    const multi = parseBom(
      '| Refdes | Value | Footprint | MPN | LCSC |\n' +
        '|---|---|---|---|---|\n' +
        '| R10 | 10k | R_0603 | RC0603FR-0710KL | C25804 |\n' +
        '| R2 | 10k | R_0603 | RC0603FR-0710KL | C25804 |\n',
    );
    const { csv } = buildExport(multi, 'jlcpcb', { boards: 1, spares: 10, includeUnverified: false });
    // Designators naturally sorted (R2 before R10) and quoted because of the comma.
    expect(csv).toBe('Comment,Designator,Footprint,LCSC Part #\n10k,"R2,R10",R_0603,C25804\n');
  });

  it('DigiKey cart CSV carries computed quantity, MPN, and manufacturer (spec: 5 boards)', () => {
    const { csv } = buildExport(rows, 'digikey', { boards: 5, spares: 10, includeUnverified: false });
    // R1 passive, 1/board × 5 = 5; ceil(5.5)=6, floor 5+2=7 → 7.
    expect(csv).toBe(
      'Manufacturer Part Number,Manufacturer,Quantity,Customer Reference\n' +
        'RC0603FR-0710KL,Yageo,7,R1\n',
    );
  });

  it('Mouser cart CSV uses the Mouser MPN header', () => {
    const { csv } = buildExport(rows, 'mouser', { boards: 1, spares: 10, includeUnverified: false });
    expect(csv).toBe(
      'Mfr. Part Number,Manufacturer,Quantity,Customer Reference\n' +
        'RC0603FR-0710KL,Yageo,3,R1\n',
    );
  });
});

describe('exclusion rules (supplier-bom-export)', () => {
  const rows = parseBom(FIXTURE_BOM);

  it('excludes MPN-less rows and UNVERIFIED rows by default, and names them', () => {
    const res = buildExport(rows, 'digikey', { boards: 1, spares: 10, includeUnverified: false });
    expect(res.included.map((r) => r.refdes)).toEqual(['R1']);
    expect(res.excluded.map((e) => `${e.row.refdes}:${e.reason}`)).toEqual(['R2:no MPN', 'U1:UNVERIFIED']);
    expect(res.warnings.join('\n')).toContain('R2');
    expect(res.warnings.join('\n')).toContain('U1');
  });

  it('--include-unverified opts UNVERIFIED-with-MPN in, but never MPN-less rows', () => {
    const res = buildExport(rows, 'digikey', { boards: 1, spares: 10, includeUnverified: true });
    expect(res.included.map((r) => r.refdes)).toEqual(['R1', 'U1']);
    // R2 has no MPN — still excluded even with the flag.
    expect(res.excluded.map((e) => e.row.refdes)).toEqual(['R2']);
    // U1 is included but still reported as unverified.
    expect(res.warnings.join('\n')).toMatch(/INCLUDED but UNVERIFIED.*U1/);
  });

  it('JLCPCB notes blank LCSC part numbers in the warnings footer', () => {
    const noLcsc = parseBom(
      '| Refdes | Value | Footprint | MPN |\n|---|---|---|---|\n| R1 | 10k | R_0603 | RC0603FR-0710KL |\n',
    );
    const res = buildExport(noLcsc, 'jlcpcb', { boards: 1, spares: 10, includeUnverified: false });
    expect(res.included.map((r) => r.refdes)).toEqual(['R1']);
    expect(res.warnings.join('\n')).toMatch(/no LCSC part #.*R1/);
  });

  it('JLCPCB warns that --boards/--spares are ignored when set to a non-default', () => {
    const boardsSet = buildExport(rows, 'jlcpcb', { boards: 25, spares: 10, includeUnverified: false });
    expect(boardsSet.warnings.join('\n')).toMatch(/--boards\/--spares are ignored for jlcpcb/);
    const sparesSet = buildExport(rows, 'jlcpcb', { boards: 1, spares: 15, includeUnverified: false });
    expect(sparesSet.warnings.join('\n')).toMatch(/--boards\/--spares are ignored for jlcpcb/);
  });

  it('JLCPCB does not warn about quantity flags at their defaults', () => {
    const res = buildExport(rows, 'jlcpcb', { boards: 1, spares: 10, includeUnverified: false });
    expect(res.warnings.join('\n')).not.toMatch(/ignored for jlcpcb/);
  });

  it('cart suppliers never emit the jlcpcb quantity-flags note', () => {
    const res = buildExport(rows, 'digikey', { boards: 25, spares: 15, includeUnverified: false });
    expect(res.warnings.join('\n')).not.toMatch(/ignored for jlcpcb/);
  });
});

describe('flag validation (cli-surface)', () => {
  it('accepts the three suppliers and rejects others', () => {
    expect(isSupplier('jlcpcb')).toBe(true);
    expect(isSupplier('acme')).toBe(false);
    expect(() => parseSupplier('acme')).toThrow(/supported: jlcpcb, digikey, mouser/);
    expect(parseSupplier('mouser')).toBe('mouser');
  });

  it('rejects non-positive-integer boards and negative spares', () => {
    expect(() => parseBoards('0')).toThrow(ExportError);
    expect(() => parseBoards('1.5')).toThrow(ExportError);
    expect(parseBoards('5')).toBe(5);
    expect(() => parseSpares('-1')).toThrow(ExportError);
    expect(parseSpares('0')).toBe(0);
  });
});

describe('export command end-to-end (supplier-bom-export)', () => {
  let cleanup: (() => Promise<void>) | null = null;
  afterEach(async () => {
    if (cleanup) await cleanup();
    cleanup = null;
  });

  async function fixtureWithBom(): Promise<string> {
    const t = await tempFixtureRepo();
    cleanup = t.cleanup;
    // init writes .copperhead/config.json (schematic path) and docs/; then we
    // replace the scaffolded BOM with our controlled, drift-clean one.
    await runInit({ repoRoot: t.repo, installHooks: false });
    await writeFile(path.join(t.repo, 'docs', 'BOM.md'), FIXTURE_BOM, 'utf8');
    return t.repo;
  }

  it('writes outputs/digikey-bom.csv from a drift-clean repo', async () => {
    const repo = await fixtureWithBom();
    const res = await runExportBom({ repoRoot: repo, supplier: 'digikey', boards: 1, spares: 10, includeUnverified: false });
    expect(res.outPath).toBe(path.join('outputs', 'digikey-bom.csv'));
    const written = await readFile(path.join(repo, res.outPath), 'utf8');
    expect(written).toBe(res.csv);
    expect(written).toContain('RC0603FR-0710KL,Yageo,3,R1');
    expect(written).not.toContain('U1'); // UNVERIFIED, excluded by default
  });

  it('refuses to export when BOM.md drifts from the schematic', async () => {
    const repo = await fixtureWithBom();
    // Change R1's value so BOM.md disagrees with the schematic (10k).
    await writeFile(path.join(repo, 'docs', 'BOM.md'), FIXTURE_BOM.replace('| 10k |', '| 47k |'), 'utf8');
    await expect(
      runExportBom({ repoRoot: repo, supplier: 'digikey', boards: 1, spares: 10, includeUnverified: false }),
    ).rejects.toThrow(/drift/i);
    // Nothing written on refusal.
    expect(existsSync(path.join(repo, 'outputs', 'digikey-bom.csv'))).toBe(false);
  });

  it('exports a BOM.md whose base columns are reordered (drift reads columns by header, not position)', async () => {
    const t = await tempFixtureRepo();
    cleanup = t.cleanup;
    await runInit({ repoRoot: t.repo, installHooks: false });
    const reordered = `| MPN | Footprint | Value | Refdes | Manufacturer | LCSC |
|---|---|---|---|---|---|
| RC0603FR-0710KL | Resistor_SMD:R_0603_1608Metric | 10k | R1 | Yageo | C25804 |
| RC0603FR-071KL | Resistor_SMD:R_0603_1608Metric | 1k | R2 | Yageo | C21190 |
| ESP32-S3-MINI-1-N8 | RF_Module:ESP32-S3-MINI-1 | ESP32-S3-MINI | U1 | Espressif | C2913202 |
`;
    await writeFile(path.join(t.repo, 'docs', 'BOM.md'), reordered, 'utf8');
    const res = await runExportBom({ repoRoot: t.repo, supplier: 'jlcpcb', boards: 1, spares: 10, includeUnverified: false });
    expect(res.csv).toContain('10k,R1,Resistor_SMD:R_0603_1608Metric,C25804');
    expect(res.included.map((r) => r.refdes)).toEqual(['R1', 'R2', 'U1']);
  });

  it('errors when there is no BOM.md to export', async () => {
    const t = await tempFixtureRepo();
    cleanup = t.cleanup;
    await expect(
      runExportBom({ repoRoot: t.repo, supplier: 'jlcpcb', boards: 1, spares: 10, includeUnverified: false }),
    ).rejects.toThrow(/BOM\.md/);
  });

  it('makes zero network calls during export (network-free invariant)', async () => {
    const repo = await fixtureWithBom();
    const originalFetch = globalThis.fetch;
    let fetched = false;
    // Any outbound fetch during a deterministic export is a contract violation.
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error('network access attempted during export');
    }) as typeof fetch;
    try {
      await runExportBom({ repoRoot: repo, supplier: 'mouser', boards: 2, spares: 10, includeUnverified: false });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetched).toBe(false);
  });
});

// #535 / #547: on a JLCPCB line the LCSC number is the part, so a row without
// one must not be grouped by Comment+Footprint alone, a placeholder in the LCSC
// column must never pass as a part number, and BOM.md rows whose MPN and LCSC
// columns disagree are reported rather than silently merged or split.
describe('JLCPCB part identity when the LCSC number is missing or inconsistent', () => {
  it('keeps different MPNs with a blank LCSC on separate lines, and names each MPN in the note', () => {
    const res = jlc(
      '| C1 | 10uF | Capacitor_SMD:C_0805 | PART-6V3 |  |\n' + '| C2 | 10uF | Capacitor_SMD:C_0805 | PART-50V |  |\n',
    );
    expect(res.csv).toBe(CSV_HEAD + '10uF,C1,Capacitor_SMD:C_0805,\n' + '10uF,C2,Capacitor_SMD:C_0805,\n');
    expect(res.warnings.join('\n')).toMatch(/no LCSC part # for C1 \(PART-6V3\), C2 \(PART-50V\)/);
  });

  it('still groups one MPN with a blank LCSC onto one line', () => {
    const res = jlc(
      '| C1 | 10uF | Capacitor_SMD:C_0805 | PART-6V3 |  |\n' + '| C2 | 10uF | Capacitor_SMD:C_0805 | PART-6V3 |  |\n',
    );
    expect(res.csv).toBe(CSV_HEAD + '10uF,"C1,C2",Capacitor_SMD:C_0805,\n');
  });

  it.each(['-', '—', '–', 'TBD', 'TODO', 'N/A', 'na', 'none', '?', '`TBD`', '--', '—–', '??', 'TBA', 'n.a.', 'N/A.'])(
    'reads LCSC placeholder %j as blank: no part number, no merge, a missing-LCSC note',
    (placeholder) => {
      const res = jlc(
        `| C1 | 10uF | C_0805 | PART-6V3 | ${placeholder} |\n` + `| C2 | 10uF | C_0805 | PART-50V | ${placeholder} |\n`,
      );
      expect(res.csv).toBe(CSV_HEAD + '10uF,C1,C_0805,\n' + '10uF,C2,C_0805,\n');
      expect(res.warnings.join('\n')).toMatch(/no LCSC part # for C1 \(PART-6V3\), C2 \(PART-50V\)/);
    },
  );

  it('treats MPNs that differ only in case as one part on a blank-LCSC line', () => {
    const res = jlc(
      '| C1 | 10uF | Capacitor_SMD:C_0805 | PART-6V3 |  |\n' + '| C2 | 10uF | Capacitor_SMD:C_0805 | part-6v3 |  |\n',
    );
    expect(res.csv).toBe(CSV_HEAD + '10uF,"C1,C2",Capacitor_SMD:C_0805,\n');
  });

  it('warns when one LCSC number is given for different MPNs (one row names the wrong part)', () => {
    const res = jlc('| C1 | 10uF | C_0805 | PART-6V3 | C111 |\n' + '| C2 | 10uF | C_0805 | PART-50V | C111 |\n');
    // The CSV follows the LCSC number, which is what JLCPCB places.
    expect(res.csv).toBe(CSV_HEAD + '10uF,"C1,C2",C_0805,C111\n');
    expect(res.warnings.join('\n')).toMatch(
      /WARNING: LCSC C111 is given for different MPNs: C1 \(PART-6V3\), C2 \(PART-50V\)/,
    );
  });

  it('warns when one MPN has different LCSC numbers', () => {
    const res = jlc('| C1 | 10uF | C_0805 | PART-6V3 | C111 |\n' + '| C2 | 10uF | C_0805 | part-6v3 | C222 |\n');
    expect(res.warnings.join('\n')).toMatch(/WARNING: MPN PART-6V3 has different LCSC numbers: C1 \(C111\), C2 \(C222\)/);
  });

  it('points at the LCSC number BOM.md already has for the same MPN, without filling it in', () => {
    const res = jlc('| C1 | 10uF | C_0805 | PART-6V3 | C111 |\n' + '| C2 | 10uF | C_0805 | PART-6V3 |  |\n');
    // BOM.md is the source of truth: the export reports the gap, it does not repair it.
    expect(res.csv).toBe(CSV_HEAD + '10uF,C1,C_0805,C111\n' + '10uF,C2,C_0805,\n');
    expect(res.warnings.join('\n')).toMatch(
      /NOTE: C2 has the same MPN as C1 \(PART-6V3\), which has LCSC C111 — add it to BOM\.md/,
    );
  });

  it('adds no consistency warning when MPN and LCSC agree', () => {
    const res = jlc('| C1 | 10uF | C_0805 | PART-6V3 | C111 |\n' + '| C2 | 10uF | C_0805 | PART-6V3 | C111 |\n');
    expect(res.warnings).toEqual([]);
  });

  it('writes the LCSC number as JLCPCB matches it: no backticks, no emphasis, uppercase', () => {
    const res = jlc('| R1 | 10k | R_0603 | RC0603FR-0710KL | `C25804` |\n' + '| R2 | 4k7 | R_0603 | RC0603FR-074K7L | **c23162** |\n');
    expect(res.csv).toBe(CSV_HEAD + '10k,R1,R_0603,C25804\n' + '4k7,R2,R_0603,C23162\n');
  });

  it('treats one LCSC number written differently as one number: one line, no warning', () => {
    const res = jlc(
      '| C1 | 10uF | C_0805 | PART-6V3 | C111 |\n' +
        '| C2 | 10uF | C_0805 | PART-6V3 | c111 |\n' +
        '| C3 | 10uF | C_0805 | PART-6V3 | `C111` |\n',
    );
    expect(res.csv).toBe(CSV_HEAD + '10uF,"C1,C2,C3",C_0805,C111\n');
    expect(res.warnings).toEqual([]);
  });

  it.each(['N/A', '–', '-', 'TBD'])(
    'keeps a row with an LCSC number and MPN %j on the JLCPCB BOM, placed by that number',
    (placeholder) => {
      const res = jlc(`| J1 | USB-C | Connector_USB:USB_C | ${placeholder} | C165948 |\n`);
      expect(res.csv).toBe(CSV_HEAD + 'USB-C,J1,Connector_USB:USB_C,C165948\n');
      expect(res.excluded).toEqual([]);
      expect(res.warnings).toEqual([
        'NOTE: no MPN for J1 (LCSC C165948) — placed by LCSC number; the digikey and mouser exports exclude it until BOM.md names an MPN',
      ]);
    },
  );

  it('leaves LCSC-only rows out of the MPN/LCSC consistency checks', () => {
    const res = jlc('| J1 | USB-C | USB_C | N/A | C165948 |\n' + '| J2 | USB-C | USB_C | PART-USB | C165948 |\n');
    expect(res.csv).toBe(CSV_HEAD + 'USB-C,"J1,J2",USB_C,C165948\n');
    expect(res.warnings.join('\n')).not.toMatch(/WARNING/);
  });

  it('still excludes a row with neither an MPN nor an LCSC number', () => {
    const res = jlc('| J1 | USB-C | USB_C | N/A | -- |\n');
    expect(res.csv).toBe(CSV_HEAD);
    expect(res.excluded.map((e) => [e.row.refdes, e.reason])).toEqual([['J1', 'no MPN']]);
  });

  it('keeps an LCSC-only row off a distributor cart', () => {
    const res = buildExport(parseBom(HEAD + '| J1 | USB-C | USB_C | N/A | C165948 |\n'), 'digikey', OPTS);
    expect(res.excluded.map((e) => [e.row.refdes, e.reason])).toEqual([['J1', 'no MPN']]);
  });
});

describe('distributor carts group MPNs case-insensitively', () => {
  it('puts MPNs that differ only in case on one cart line', () => {
    const res = buildExport(
      parseBom(
        '| Refdes | Value | Footprint | MPN | Manufacturer |\n|---|---|---|---|---|\n' +
          '| C1 | 10uF | C_0805 | PART-6V3 | Acme |\n' +
          '| C2 | 10uF | C_0805 | part-6v3 | Acme |\n',
      ),
      'digikey',
      { boards: 1, spares: 10, includeUnverified: false },
    );
    expect(res.csv).toBe(
      'Manufacturer Part Number,Manufacturer,Quantity,Customer Reference\n' + 'PART-6V3,Acme,4,"C1,C2"\n',
    );
  });

  const cart = (body: string) =>
    buildExport(
      parseBom('| Refdes | Value | Footprint | MPN | Manufacturer |\n|---|---|---|---|---|\n' + body),
      'digikey',
      { boards: 1, spares: 10, includeUnverified: false },
    );

  it('takes the Manufacturer from a later row when the first row leaves it blank', () => {
    const res = cart('| C1 | 10uF | C_0805 | part-6v3 |  |\n' + '| C2 | 10uF | C_0805 | PART-6V3 | Acme |\n');
    expect(res.csv).toBe(
      'Manufacturer Part Number,Manufacturer,Quantity,Customer Reference\n' + 'part-6v3,Acme,4,"C1,C2"\n',
    );
    expect(res.warnings).toEqual([]);
  });

  it('warns when rows merged on one MPN name different manufacturers', () => {
    const res = cart('| C1 | 10uF | C_0805 | PART-6V3 | Acme |\n' + '| C2 | 10uF | C_0805 | part-6v3 | Globex |\n');
    expect(res.warnings).toEqual([
      'WARNING: MPN PART-6V3 has different manufacturers: C1 (Acme), C2 (Globex) — the cart line carries one; check BOM.md',
    ]);
  });
});

describe('placeholder MPNs never reach a distributor cart', () => {
  it.each(['N/A', '–', 'TBC', '?'])('excludes MPN %j as no MPN', (placeholder) => {
    const res = buildExport(
      parseBom(`| Refdes | Value | Footprint | MPN |\n|---|---|---|---|\n| C1 | 10uF | C_0805 | ${placeholder} |\n`),
      'digikey',
      { boards: 1, spares: 10, includeUnverified: false },
    );
    expect(res.csv).toBe('Manufacturer Part Number,Manufacturer,Quantity,Customer Reference\n');
    expect(res.excluded.map((e) => [e.row.refdes, e.reason])).toEqual([['C1', 'no MPN']]);
  });
});

describe('markdown-decorated cells are the same part', () => {
  it.each(['`RC0603FR-0710KL`', '**RC0603FR-0710KL**', '*RC0603FR-0710KL*', '__RC0603FR-0710KL__', '[RC0603FR-0710KL](https://example.com/p)'])(
    'reads MPN %j as the plain MPN: one JLCPCB line, no "different MPNs" warning',
    (decorated) => {
      const res = jlc(`| R1 | 10k | R_0603 | ${decorated} | C98220 |\n` + '| R2 | 10k | R_0603 | RC0603FR-0710KL | C98220 |\n');
      expect(res.csv).toBe(CSV_HEAD + '10k,"R1,R2",R_0603,C98220\n');
      expect(res.warnings).toEqual([]);
    },
  );

  it('keeps one part on one blank-LCSC line when one row bolds its MPN', () => {
    const res = jlc('| C1 | 10uF | C_0805 | **CL21A106KAYNNNE** |  |\n' + '| C2 | 10uF | C_0805 | CL21A106KAYNNNE |  |\n');
    expect(res.csv).toBe(CSV_HEAD + '10uF,"C1,C2",C_0805,\n');
  });

  it('orders the plain MPN on a distributor cart, one line', () => {
    const res = buildExport(
      parseBom(HEAD + '| R1 | 10k | R_0603 | `RC0603FR-0710KL` |  |\n' + '| R2 | 10k | R_0603 | RC0603FR-0710KL |  |\n'),
      'digikey',
      OPTS,
    );
    expect(res.csv).toBe('Manufacturer Part Number,Manufacturer,Quantity,Customer Reference\nRC0603FR-0710KL,,4,"R1,R2"\n');
  });

  it('writes the footprint without backticks, grouping it with the plain spelling', () => {
    const res = jlc('| R1 | 10k | `R_0603` | RC0603FR-0710KL | C98220 |\n' + '| R2 | 10k | R_0603 | RC0603FR-0710KL | C98220 |\n');
    expect(res.csv).toBe(CSV_HEAD + '10k,"R1,R2",R_0603,C98220\n');
  });

  it.each([
    ['[C98220](https://jlcpcb.com/partdetail/C98220)', 'a markdown link'],
    ['C98220 (basic)', 'a basic/extended note'],
    ['**c98220** (UNVERIFIED)', 'emphasis and an annotation'],
  ])('takes the LCSC number out of %j (%s)', (cell) => {
    const res = jlc(`| R1 | 10k | R_0603 | RC0603FR-0710KL | ${cell} |\n` + '| R2 | 10k | R_0603 | RC0603FR-0710KL | C98220 |\n');
    expect(res.csv).toBe(CSV_HEAD + (cell.includes('UNVERIFIED') ? '10k,R2,R_0603,C98220\n' : '10k,"R1,R2",R_0603,C98220\n'));
    expect(res.warnings.join('\n')).not.toMatch(/different LCSC numbers/);
  });

  it('keeps an LCSC cell with two numbers as written, rather than guessing', () => {
    const res = jlc('| R1 | 10k | R_0603 | RC0603FR-0710KL | C98220 or C25804 |\n');
    expect(res.csv).toBe(CSV_HEAD + '10k,R1,R_0603,C98220 or C25804\n');
    expect(res.warnings).toEqual([expect.stringContaining('no LCSC part # for R1 (RC0603FR-0710KL; its LCSC cell says "C98220 or C25804")')]);
  });

  it.each([
    ['https://www.lcsc.com/product-detail/Chip-Resistor_C98220.html', 'a product URL'],
    ['C98220 (same as C3)', 'a note naming a refdes'],
    ['(C98220)', 'a number in parentheses'],
  ])('reads the one LCSC number in %j (%s)', (cell) => {
    const res = jlc(`| R1 | 10k | R_0603 | RC0603FR-0710KL | ${cell} |\n` + '| R2 | 10k | R_0603 | RC0603FR-0710KL | C98220 |\n');
    expect(res.csv).toBe(CSV_HEAD + '10k,"R1,R2",R_0603,C98220\n');
    expect(res.warnings).toEqual([]);
  });

  it('does not read an LCSC number out of a longer part number', () => {
    expect(jlc('| C1 | 1nF | C_0805 | C0805C102K5RACTU | C0805C102K5RACTU |\n').csv).toBe(CSV_HEAD + '1nF,C1,C_0805,C0805C102K5RACTU\n');
  });
});

describe('an LCSC cell that holds a note is not a part number', () => {
  it.each(['pending', 'ask JLC', 'see notes', 'C98220 or C25804'])('keeps a row with no MPN and LCSC %j off the JLCPCB BOM', (cell) => {
    const res = jlc(`| J1 | USB-C | USB_C | - | ${cell} |\n`);
    expect(res.csv).toBe(CSV_HEAD);
    expect(res.excluded.map((e) => [e.row.refdes, e.reason])).toEqual([['J1', 'no MPN']]);
    expect(res.warnings).toEqual([expect.stringContaining('EXCLUDED (no MPN): J1')]);
  });

  it('keeps different parts with one note on separate lines, names both, and warns of no conflict', () => {
    const res = jlc('| C1 | 10uF | C_0805 | PART-6V3 | pending |\n' + '| C2 | 10uF | C_0805 | PART-50V | pending |\n');
    expect(res.csv).toBe(CSV_HEAD + '10uF,C1,C_0805,pending\n10uF,C2,C_0805,pending\n');
    expect(res.warnings).toEqual([expect.stringMatching(/^NOTE: no LCSC part # for C1 \(PART-6V3; .*"pending"\), C2 \(PART-50V; .*"pending"\)/)]);
  });

  it('points a row with a note at the number another row has for its MPN', () => {
    const res = jlc('| C1 | 10uF | C_0805 | CL21 | C15850 |\n' + '| C2 | 10uF | C_0805 | CL21 | pending |\n');
    expect(res.warnings).toContainEqual(expect.stringMatching(/^NOTE: C2 has the same MPN as C1 \(CL21\), which has LCSC C15850/));
    expect(res.warnings.join('\n')).not.toMatch(/different LCSC numbers/);
  });
});

describe('notices about several rows, and unverified LCSC-only rows', () => {
  it('includes an UNVERIFIED LCSC-only row on request, naming it by its LCSC number', () => {
    const res = buildExport(parseBom(HEAD + '| J1 | USB-C | USB_C | UNVERIFIED | C165948 |\n'), 'jlcpcb', { ...OPTS, includeUnverified: true });
    expect(res.csv).toBe(CSV_HEAD + 'USB-C,J1,USB_C,C165948\n');
    expect(res.warnings).toContainEqual(expect.stringContaining('INCLUDED but UNVERIFIED (--include-unverified): J1 (LCSC C165948)'));
  });

  it('says "them" for two LCSC-only rows', () => {
    const res = jlc('| J1 | USB-C | USB_C | - | C165948 |\n' + '| J2 | JST | JST_PH | - | C131337 |\n');
    expect(res.warnings).toEqual([expect.stringMatching(/^NOTE: no MPN for J1 \(LCSC C165948\), J2 \(LCSC C131337\) .* exclude them until BOM\.md names an MPN$/)]);
  });

  it('says "have" for two rows missing a number a third has', () => {
    const res = jlc('| C1 | 10uF | C_0805 | CL21 | C15850 |\n' + '| C2 | 10uF | C_0805 | CL21 |  |\n' + '| C3 | 10uF | C_0805 | CL21 |  |\n');
    expect(res.warnings).toContainEqual(expect.stringContaining('NOTE: C2, C3 have the same MPN as C1 (CL21), which has LCSC C15850'));
  });
});
