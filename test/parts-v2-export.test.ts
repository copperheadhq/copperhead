import { describe, it, expect, afterEach } from 'vitest';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { buildExport, parseBom, SUPPLIERS } from '../src/kicad/bom-export.js';
import { parseMarkdownTables } from '../src/memory/bom-table.js';
import { runExportBom, emitCreateJlcpcbBom } from '../src/commands/export.js';
import { runPartsCheck, runPartsRender } from '../src/commands/parts.js';
import { configPath } from '../src/config.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';
import { flat, flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs, design D5: the supplier export reads the parts
// manifest. Version 2 is gated on complete, correct part data; version 1 and
// a repo with no manifest order exactly what they did before.

function parse(obj: unknown): PartsManifest {
  const { manifest, findings } = parseManifest(flatJson(obj));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
}

/** A version 2 manifest exercising every row kind the export distinguishes. */
const RICH = {
  version: 2,
  parts: [
    {
      ref: 'R1', value: '10k', category: 'resistor', manufacturer: 'Yageo', mpn: 'RC0603FR-0710KL', package: '0603', rationale: 'pullup | strap',
      suppliers: [{ supplier: 'lcsc', partNumber: 'C25804' }, { supplier: 'digikey', partNumber: '311-10.0KHRCT-ND' }],
      alternates: [{ manufacturer: 'Vishay', mpn: 'CRCW060310K0FKEA' }], specs: { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, verified: true,
    },
    { ref: 'R2', value: '10k', manufacturer: 'yageo', mpn: 'rc0603fr-0710kl', package: '0603', verified: true },
    { ref: 'C1', value: '100nF', package: '0402', suppliers: [{ supplier: 'jlcpcb', partNumber: 'c1525' }] },
    { ref: 'C2', value: '100nF', package: '0402', suppliers: [{ supplier: 'lcsc', partNumber: 'C1525' }], verified: true },
    { ref: 'U1', value: 'MCU8', category: 'ic', manufacturer: 'Acme', mpn: 'MCU8-SOIC', libId: 'L:MCU8', footprint: 'Package_SO:SOIC-8', singleSource: 'only Acme' },
    { ref: 'BT1', value: '500mAh', manufacturer: 'PKCell', mpn: 'LP503035', offBoard: true, verified: true },
    { ref: 'H1', value: 'MountingHole', footprint: 'MountingHole:MountingHole_3.2mm_M3', noPart: true },
  ],
};

describe('version 2 render (BOM.md as the manifest\'s view)', () => {
  const md = renderManifest(parse(RICH));

  it('keeps the version 1 columns first and appends the structured ones', () => {
    expect(md).toContain('| Refdes | Value | Footprint | MPN | Rationale | Symbol | Manufacturer | LCSC | Category | Specs | Alternates |');
    expect(md).toContain('| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | pullup \\| strap | Device:R | Yageo | C25804 | resistor | type general · resistance 10k · tolerance ±1% · power 0.1W · composition thick | Vishay CRCW060310K0FKEA |');
  });

  it('marks an inferred category, a single source, an unverified LCSC-only part, off-board and no-part', () => {
    expect(md).toMatch(/\| R2 \|.*\| resistor \(inferred\) \|/);
    expect(md).toMatch(/\| U1 \|.*\(single source: only Acme\) \|/);
    expect(md).toMatch(/\| C1 \| 100nF \|.*\|  \|  \| Device:C \|  \| C1525 \(UNVERIFIED\) \|/);
    expect(md).toMatch(/\| C2 \|.*\| C1525 \|/);
    expect(md).toMatch(/\| BT1 \| 500mAh \| \(off-board\) \|/);
    expect(md).toMatch(/\| H1 \|.*\| \(no part\) \|/);
  });

  it('is deterministic: spec key order in the JSON does not change the render', () => {
    const reordered = structuredClone(RICH);
    reordered.parts[0]!.specs = { composition: 'thick', power: '0.1W', resistance: '10k', type: 'general', tolerance: '±1%' };
    expect(renderManifest(parse(reordered))).toBe(md);
    expect(renderManifest(parse(RICH))).toBe(md);
  });

  it('reads back with the escaped pipe kept inside its cell (every row has the header\'s cell count)', () => {
    const rows = parseMarkdownTables(md).filter((r) => r.cells.length > 4);
    for (const r of rows) expect(r.cells).toHaveLength(11);
    expect(rows.find((r) => r.cells[0] === 'R1')!.cells[4]).toBe('pullup | strap');
  });
});

describe('export rows: the manifest and its render agree', () => {
  it('gives the same rows from the version 2 manifest as from parsing its render', () => {
    const m = parse(RICH);
    expect(manifestRows(m)).toEqual(parseBom(renderManifest(m)));
  });

  it('gives the same CSVs either way, for every supplier and unverified mode', () => {
    const m = parse(RICH);
    for (const s of SUPPLIERS) {
      for (const includeUnverified of [false, true]) {
        const opts = { boards: 3, spares: 10, includeUnverified };
        expect(buildExport(manifestRows(m), s, opts).csv).toBe(buildExport(parseBom(renderManifest(m)), s, opts).csv);
      }
    }
  });

  it('groups case-variant MPNs, keeps an LCSC-only part on JLCPCB, and leaves off-board and no-part where they belong', () => {
    const m = parse(RICH);
    const jlc = buildExport(manifestRows(m), 'jlcpcb', { boards: 1, spares: 10, includeUnverified: false });
    expect(jlc.csv).toBe(
      ['Comment,Designator,Footprint,LCSC Part #', '100nF,C2,Capacitor_SMD:C_0402_1005Metric,C1525', '10k,R1,Resistor_SMD:R_0603_1608Metric,C25804', '10k,R2,Resistor_SMD:R_0603_1608Metric,', ''].join('\n'),
    );
    expect(jlc.excluded.map((e) => `${e.row.refdes}:${e.reason}`)).toEqual(['C1:UNVERIFIED', 'U1:UNVERIFIED', 'BT1:off-board', 'H1:board feature']);
    const dk = buildExport(manifestRows(m), 'digikey', { boards: 1, spares: 10, includeUnverified: false });
    expect(dk.csv).toContain('RC0603FR-0710KL,Yageo,4,"R1,R2"');
    expect(dk.csv).toContain('LP503035,PKCell,2,BT1');
  });
});

describe('export bom end to end', () => {
  let cleanup: (() => Promise<void>) | null = null;
  afterEach(async () => {
    if (cleanup) await cleanup();
    cleanup = null;
  });

  /** The open-key fixture's three parts (drift-clean against its schematic), complete, version 2. */
  const COMPLETE = {
    version: 2,
    parts: [
      {
        ref: 'R1', value: '10k', manufacturer: 'Yageo', mpn: 'RC0603FR-0710KL', footprint: 'Resistor_SMD:R_0603_1608Metric',
        suppliers: [{ supplier: 'lcsc', partNumber: 'C25804' }], alternates: [{ manufacturer: 'Vishay', mpn: 'CRCW060310K0FKEA' }],
        specs: { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, verified: true,
      },
      {
        ref: 'R2', value: '1k', manufacturer: 'Yageo', mpn: 'RC0603FR-071KL', footprint: 'Resistor_SMD:R_0603_1608Metric',
        suppliers: [{ supplier: 'lcsc', partNumber: 'C21190' }], alternates: [{ manufacturer: 'Vishay', mpn: 'CRCW06031K00FKEA' }],
        specs: { type: 'general', resistance: '1k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, verified: true,
      },
      {
        ref: 'U1', value: 'ESP32-S3-MINI', category: 'ic', manufacturer: 'Espressif', mpn: 'ESP32-S3-MINI-1-N8', footprint: 'RF_Module:ESP32-S3-MINI-1',
        suppliers: [{ supplier: 'lcsc', partNumber: 'C2913202' }], singleSource: 'Espressif module', verified: true,
      },
    ],
  };

  async function repoWith(manifest: unknown | null, opts: { schematic?: boolean } = {}): Promise<string> {
    const t = await tempFixtureRepo();
    cleanup = t.cleanup;
    await runInit({ repoRoot: t.repo, installHooks: false });
    if (opts.schematic === false) {
      const file = configPath(t.repo);
      const config = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...config, schematic: null }));
    }
    if (manifest !== null) {
      await writeFile(path.join(t.repo, 'docs', 'parts.intent.json'), typeof manifest === 'string' ? manifest : JSON.stringify(flat(manifest), null, 2));
      if (typeof manifest !== 'string') await runPartsRender(t.repo);
    }
    return t.repo;
  }
  const exp = (repoRoot: string, extra: Record<string, unknown> = {}) =>
    runExportBom({ repoRoot, supplier: 'digikey', boards: 1, spares: 10, includeUnverified: false, ...extra });

  it('exports a complete version 2 manifest from its structured data', async () => {
    const repo = await repoWith(COMPLETE);
    const res = await exp(repo);
    expect(res.source).toBe('manifest');
    expect(res.manifestVersion).toBe(2);
    expect(res.warnings).toEqual([]);
    expect(res.csv).toBe(
      ['Manufacturer Part Number,Manufacturer,Quantity,Customer Reference', 'RC0603FR-0710KL,Yageo,3,R1', 'RC0603FR-071KL,Yageo,3,R2', 'ESP32-S3-MINI-1-N8,Espressif,2,U1', ''].join('\n'),
    );
    expect(res.parts!.map((p) => [p.ref, p.category, p.lcsc])).toEqual([['R1', 'resistor', 'C25804'], ['R2', 'resistor', 'C21190'], ['U1', 'ic', 'C2913202']]);
    const jlc = await exp(repo, { supplier: 'jlcpcb' });
    expect(jlc.csv).toContain('10k,R1,Resistor_SMD:R_0603_1608Metric,C25804');
  });

  it('refuses a version 2 manifest with gaps, listing every one, and writes no file', async () => {
    const m = structuredClone(COMPLETE);
    delete (m.parts[0] as Record<string, unknown>).manufacturer;
    delete (m.parts[1]!.specs as Record<string, string>).power;
    const repo = await repoWith(m);
    const err = await exp(repo).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/is missing 2 required field\(s\); fill them in, or re-run with --allow-incomplete/);
    expect(err).toContain('R1: no "manufacturer"');
    expect(err).toContain('R2: no specs.power (rated power)');
    expect(existsSync(path.join(repo, 'outputs', 'digikey-bom.csv'))).toBe(false);
  });

  it('exports with --allow-incomplete, one INCOMPLETE warning per gap', async () => {
    const m = structuredClone(COMPLETE);
    delete (m.parts[0] as Record<string, unknown>).manufacturer;
    const repo = await repoWith(m);
    const res = await exp(repo, { allowIncomplete: true });
    expect(res.warnings).toEqual(['INCOMPLETE (--allow-incomplete): R1: no "manufacturer"; name who makes the part (it goes on the distributor carts)']);
    expect(res.csv).toContain('RC0603FR-0710KL,,3,R1');
  });

  it('exports past a warning, and shows it there and in parts check', async () => {
    const m = structuredClone(COMPLETE);
    Object.assign(m.parts[2]!, { lifecycle: { status: 'nrnd' } });
    const repo = await repoWith(m);
    const clean = await exp(repo);
    expect(clean.warnings.filter((w) => w.startsWith('CHECK:'))).toEqual([expect.stringContaining('CHECK: U1: lifecycle is nrnd')]);
    expect(clean.csv).toContain('ESP32-S3-MINI-1-N8');
    expect(await runPartsCheck(repo)).toMatchObject({ ok: true, errors: [], gaps: [], warnings: [{ ref: 'U1', detail: expect.stringContaining('lifecycle is nrnd') }] });
  });

  it('a part not fitted is on no order, keeps its data, and is listed as not fitted', async () => {
    const m = structuredClone(COMPLETE);
    Object.assign(m.parts[1]!, { dnp: true });
    const repo = await repoWith(m);
    // until the schematic says so too, nothing is ordered: one of the two is wrong
    await expect(exp(repo, {})).rejects.toThrow(/R2 is not fitted \(dnp\).*R2 is fitted in the schematic/);
    const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
    const text = await readFile(sch, 'utf8');
    const at = text.lastIndexOf('(symbol', text.indexOf('(property "Reference" "R2"'));
    await writeFile(sch, `${text.slice(0, at)}(symbol (dnp yes)${text.slice(at + '(symbol'.length).replace('(dnp no)', '')}`);
    for (const supplier of ['jlcpcb', 'digikey', 'mouser'] as const) {
      const res = await exp(repo, { supplier });
      expect(res.csv).not.toContain('R2');
      expect(res.excluded.map((x) => [x.row.refdes, x.reason])).toEqual([['R2', 'not fitted']]);
      expect(res.warnings.filter((w) => w.includes('R2'))).toEqual([]);
      expect(res.parts!.find((p) => p.ref === 'R2')).toMatchObject({ dnp: true, mpn: m.parts[1]!.mpn });
    }
    expect(await readFile(path.join(repo, (await emitCreateJlcpcbBom(repo))!.outPath!), 'utf8')).not.toContain('R2');
  });

  it('gives each order line with its refdes and quantity, and the hash of the manifest it came from', async () => {
    const repo = await repoWith(COMPLETE);
    const res = await exp(repo, { boards: 2 });
    expect(res.lines.map((l) => [l.refdes, l.mpn, l.manufacturer, l.lcsc])).toEqual([
      [['R1'], 'RC0603FR-0710KL', 'Yageo', 'C25804'], [['R2'], 'RC0603FR-071KL', 'Yageo', 'C21190'], [['U1'], 'ESP32-S3-MINI-1-N8', 'Espressif', 'C2913202'],
    ]);
    // the quantities are the CSV's own
    expect(res.lines.map((l) => String(l.quantity))).toEqual(res.csv.trim().split('\n').slice(1).map((l) => l.split(',')[2]));
    expect((await exp(repo, { supplier: 'jlcpcb' })).lines.every((l) => l.quantity === null)).toBe(true);
    expect(res.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await runPartsCheck(repo)).manifestSha256).toBe(res.manifestSha256);
    expect(res.parts![0]!.alternates[0]!.comparison.find((c) => c.field === 'resistance')).toMatchObject({ result: 'unknown' });
  });

  it('two components with one MPN, however spaced, are refused; version 1 orders them as it did', async () => {
    const parts = (version: number) => ({ version, parts: ['RC 1', 'RC1'].map((mpn, i) => ({ ref: `R${i + 1}`, value: i ? '1k' : '10k', footprint: 'Resistor_SMD:R_0603_1608Metric', mpn, verified: true })).concat({ ref: 'U1', value: 'ESP32-S3-MINI', footprint: 'RF_Module:ESP32-S3-MINI-1', mpn: 'U', verified: true }) });
    await expect(exp(await repoWith(parts(2)), { allowIncomplete: true })).rejects.toThrow(/are one part \(MPN RC 1\); keep one/);
    await cleanup!();
    expect((await exp(await repoWith(parts(1)))).lines.map((l) => l.refdes)).toEqual([['R1'], ['R2'], ['U1']]);
  });

  it('refdes that name one component are one order line', async () => {
    const repo = await repoWith({ version: 2, parts: ['R1', 'R2'].map((ref) => ({ ref, value: '10k', footprint: 'R:R_0603', mpn: 'RC1', verified: true })) }, { schematic: false });
    const csv = await readFile(path.join(repo, (await emitCreateJlcpcbBom(repo)).outPath!), 'utf8');
    expect(csv.trim().split('\n').slice(1)).toEqual([expect.stringContaining('"R1,R2"')]);
  });

  it('the create pipeline writes no file from wrong data, and removes an earlier one', async () => {
    const repo = await repoWith(COMPLETE);
    const { outPath } = await emitCreateJlcpcbBom(repo);
    expect(existsSync(path.join(repo, outPath!))).toBe(true);
    const bad = structuredClone(COMPLETE);
    bad.parts[0]!.specs.power = 'a lot';
    await writeFile(path.join(repo, 'docs', 'parts.intent.json'), JSON.stringify(flat(bad)));
    expect(await emitCreateJlcpcbBom(repo)).toEqual({ outPath: null, errors: [expect.stringContaining('R1: specs.power')], reason: 'part-data', manifestFile: path.join('docs', 'parts.intent.json') });
    expect(existsSync(path.join(repo, outPath!))).toBe(false);
  });

  it('version 1 and BOM.md-only exports name no hash', async () => {
    expect(await exp(await repoWith(null))).toMatchObject({ manifestSha256: null });
    await cleanup!();
    expect(await exp(await repoWith({ version: 1, parts: COMPLETE.parts.map((p) => ({ ref: p.ref, value: p.value, footprint: p.footprint, mpn: p.mpn, verified: true })) }))).toMatchObject({ manifestSha256: null, manifestVersion: 1 });
  });

  it('refuses wrong data even with --allow-incomplete', async () => {
    const m = structuredClone(COMPLETE);
    (m.parts[0]!.specs as Record<string, string>).power = 'a lot';
    m.parts[1]!.suppliers = [{ supplier: 'lcsc', partNumber: 'TBD' }];
    const repo = await repoWith(m);
    const err = await exp(repo, { allowIncomplete: true }).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/has 2 part data error\(s\); fix them before ordering \(--allow-incomplete does not skip these\)/);
    expect(err).toContain('R1: specs.power');
    expect(err).toContain('R2: lcsc part number "TBD" is a placeholder');
  });

  it('refuses an unreadable manifest rather than falling back to BOM.md', async () => {
    const repo = await repoWith(null);
    await writeFile(path.join(repo, 'docs', 'parts.intent.json'), '{"version": 2, "parts": [');
    const err = await exp(repo).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/parts\.intent\.json is not a valid parts manifest \(parts manifest is not valid JSON/);
  });

  it.each([true, false])('refuses a hand-edited BOM.md (schematic configured: %s)', async (schematic) => {
    const repo = await repoWith(COMPLETE, { schematic });
    const bom = path.join(repo, 'docs', 'BOM.md');
    await writeFile(bom, (await readFile(bom, 'utf8')).replace('RC0603FR-071KL', 'RC0603JR-071KL'));
    const err = await exp(repo).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/BOM\.md drifts; edit docs\/parts\.intent\.json \(never BOM\.md, which is its render\), run `copperhead parts render`/);
    expect(err).toContain('R2 MPN RC0603JR-071KL');
  });

  it('keeps the BOM.md path in a repo with no manifest: same CSV, plus a migration note', async () => {
    const repo = await repoWith(null);
    const bom = await readFile(path.join(repo, 'docs', 'BOM.md'), 'utf8');
    const res = await exp(repo);
    expect(res.source).toBe('bom-md');
    expect(res.parts).toBeNull();
    expect(res.csv).toBe(buildExport(parseBom(bom), 'digikey', { boards: 1, spares: 10, includeUnverified: false }).csv);
    expect(res.warnings[0]).toMatch(/^NOTE: exported from BOM\.md because there is no docs\/parts\.intent\.json; run `copperhead parts import`/);
  });

  it('exports a version 1 manifest exactly as its BOM.md render, with no completeness gate', async () => {
    const v1 = { version: 1, parts: COMPLETE.parts.map(({ ref, value, mpn, footprint, verified }) => ({ ref, value, mpn, footprint, verified })) };
    const repo = await repoWith(v1);
    const bom = await readFile(path.join(repo, 'docs', 'BOM.md'), 'utf8');
    for (const supplier of SUPPLIERS) {
      const res = await exp(repo, { supplier });
      expect(res.source).toBe('manifest');
      expect(res.manifestVersion).toBe(1);
      expect(res.csv).toBe(buildExport(parseBom(bom), supplier, { boards: 1, spares: 10, includeUnverified: false }).csv);
    }
  });

  it('makes zero network calls exporting a version 2 manifest', async () => {
    const repo = await repoWith(COMPLETE);
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error('network access attempted during export');
    }) as typeof fetch;
    try {
      await exp(repo);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetched).toBe(false);
  });

  it('with no manifest: names a missing BOM.md, and tells a drifted one to be fixed there', async () => {
    const repo = await repoWith(null);
    const bom = path.join(repo, 'docs', 'BOM.md');
    await writeFile(bom, '| Refdes | Value | Footprint | MPN |\n|---|---|---|---|\n| R1 | 47k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0747KL |\n');
    await expect(exp(repo)).rejects.toThrow(/^BOM\.md drifts from the schematic; run `copperhead check`/);
    await rm(bom);
    await expect(exp(repo)).rejects.toThrow(/^no docs\/BOM\.md to export/);
  });

  it('the create pipeline\'s JLCPCB emit reads the manifest, not BOM.md', async () => {
    const repo = await repoWith(COMPLETE);
    await rm(path.join(repo, 'docs', 'BOM.md'));
    const out = await emitCreateJlcpcbBom(repo);
    expect(await readFile(path.join(repo, out!.outPath!), 'utf8')).toContain('C25804');
  });

  it('the create pipeline\'s JLCPCB emit never throws on an incomplete manifest', async () => {
    const m = structuredClone(COMPLETE);
    delete (m.parts[0] as Record<string, unknown>).manufacturer;
    const repo = await repoWith(m);
    const out = await emitCreateJlcpcbBom(repo);
    expect(out.errors).toEqual([]);
    expect(await readFile(path.join(repo, out.outPath!), 'utf8')).toContain('10k,R1,Resistor_SMD:R_0603_1608Metric,C25804');
  });

  it('the create pipeline\'s JLCPCB emit refuses an unparseable manifest: no fall back to BOM.md, and an earlier file is removed (D7)', async () => {
    const repo = await repoWith(COMPLETE);
    const csv = path.join(repo, 'outputs', 'jlcpcb-bom.csv');
    expect((await emitCreateJlcpcbBom(repo)).outPath).toBe(path.join('outputs', 'jlcpcb-bom.csv'));
    expect(existsSync(csv)).toBe(true);
    expect(existsSync(path.join(repo, 'docs', 'BOM.md'))).toBe(true);
    await writeFile(path.join(repo, 'docs', 'parts.intent.json'), '{bad');
    const out = await emitCreateJlcpcbBom(repo);
    expect(out).toEqual({ outPath: null, errors: [expect.any(String)], reason: 'invalid-manifest', manifestFile: path.join('docs', 'parts.intent.json') });
    expect(out.errors[0]!.length).toBeGreaterThan(0);
    expect(existsSync(csv)).toBe(false);
  });

  it('the create pipeline\'s JLCPCB emit keeps the BOM.md path when there is no manifest', async () => {
    const repo = await repoWith(COMPLETE);
    await rm(path.join(repo, 'docs', 'parts.intent.json'));
    const out = await emitCreateJlcpcbBom(repo);
    expect(out).toEqual({ outPath: path.join('outputs', 'jlcpcb-bom.csv'), errors: [] });
    expect(await readFile(path.join(repo, out.outPath!), 'utf8')).toContain('C25804');
  });
});
