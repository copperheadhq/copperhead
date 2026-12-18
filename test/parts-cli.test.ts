import { describe, it, expect } from 'vitest';
import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';
import { flat } from './helpers/flat-manifest.js';

// add-structured-part-specs: the CLI surface end to end, through the real
// entry point: exit codes, stdout vs stderr, and the migration path a user
// walks (export from BOM.md → parts import → parts check → export).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = (repo: string, args: string[]) =>
  execa('npx', ['tsx', 'src/cli.ts', '--repo', repo, ...args], { cwd: ROOT, reject: false, env: { ...process.env, NO_COLOR: '1' } });

// drift-clean against the fixture schematic (values exactly as drawn); ratings in their own columns
const BOM = `| Refdes | Value | Footprint | MPN | Manufacturer | LCSC | Tolerance | Power |
|---|---|---|---|---|---|---|---|
| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C25804 | 1% | 0.1W |
| R2 | 1k | Resistor_SMD:R_0603_1608Metric | RC0603FR-071KL | Yageo | C21190 | | |
| U1 | ESP32-S3-MINI | RF_Module:ESP32-S3-MINI-1 | ESP32-S3-MINI-1-N8 | Espressif | C2913202 | | |
`;

describe('copperhead parts / export bom (CLI)', () => {
  it('walks the migration: BOM.md export, import, check, gated export, --allow-incomplete', async () => {
    const t = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: t.repo, installHooks: false });
      await writeFile(path.join(t.repo, 'docs', 'BOM.md'), BOM);

      // 1. no manifest: exports from BOM.md, the note on stderr, exit 0
      const legacy = await cli(t.repo, ['export', 'bom', '--supplier', 'digikey']);
      expect(legacy.exitCode).toBe(0);
      expect(legacy.stderr).toMatch(/NOTE: exported from BOM\.md because there is no docs\/parts\.intent\.json/);
      expect(legacy.stdout).toMatch(/wrote outputs\/digikey-bom\.csv \(3 part\(s\), 0 excluded\)/);
      const legacyCsv = await readFile(path.join(t.repo, 'outputs', 'digikey-bom.csv'), 'utf8');

      // 2. dry run writes nothing; import writes and reports what is left
      const dry = await cli(t.repo, ['parts', 'import', '--dry-run']);
      expect(dry.exitCode).toBe(0);
      expect(dry.stdout).toContain('"version": 2');
      expect(dry.stdout).toMatch(/would write docs\/parts\.intent\.json \(version 2, 3 part\(s\)\)/);
      const imp = await cli(t.repo, ['parts', 'import']);
      expect(imp.exitCode).toBe(0);
      expect(imp.stdout).toMatch(/wrote docs\/parts\.intent\.json \(version 2, 3 part\(s\)\) from docs\/BOM\.md and re-rendered docs\/BOM\.md/);
      expect(imp.stdout).toMatch(/previous file kept at \.copperhead\/backups\/.+\/BOM\.md/);
      expect(imp.stdout).toMatch(/required field\(s\) still missing/);

      // 3. a second import refuses; render is a no-op
      const again = await cli(t.repo, ['parts', 'import']);
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toMatch(/already version 2/);
      const render = await cli(t.repo, ['parts', 'render']);
      expect(render.exitCode).toBe(0);
      expect(render.stdout).toMatch(/already the render; unchanged/);

      // 4. check fails on gaps, human and JSON
      const check = await cli(t.repo, ['parts', 'check']);
      expect(check.exitCode).toBe(1);
      expect(check.stdout).toMatch(/required field\(s\) missing \(block the export unless --allow-incomplete\)/);
      expect(check.stdout).toContain('R1: no "alternates"');
      const checkJson = await cli(t.repo, ['--json', 'parts', 'check']);
      expect(checkJson.exitCode).toBe(1);
      const parsed = JSON.parse(checkJson.stdout);
      expect(parsed).toMatchObject({ ok: false, state: 'ok', version: 2, errors: [] });
      expect(parsed.parts.map((p: { ref: string; category: string }) => [p.ref, p.category])).toEqual([['R1', 'resistor'], ['R2', 'resistor'], ['U1', 'ic']]);

      // 5. the export refuses until complete; --allow-incomplete exports the same order as before
      const gated = await cli(t.repo, ['export', 'bom', '--supplier', 'digikey']);
      expect(gated.exitCode).toBe(1);
      expect(gated.stderr).toMatch(/missing \d+ required field\(s\); fill them in, or re-run with --allow-incomplete/);
      const allowed = await cli(t.repo, ['export', 'bom', '--supplier', 'digikey', '--allow-incomplete']);
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stderr).toMatch(/^INCOMPLETE \(--allow-incomplete\): R1: no "alternates"/m);
      expect(await readFile(path.join(t.repo, 'outputs', 'digikey-bom.csv'), 'utf8')).toBe(legacyCsv);

      // 6. --json export carries the structured view
      const json = await cli(t.repo, ['--json', 'export', 'bom', '--supplier', 'jlcpcb', '--allow-incomplete']);
      expect(json.exitCode).toBe(0);
      const res = JSON.parse(json.stdout);
      expect(res).toMatchObject({ source: 'manifest', manifestVersion: 2 });
      expect(res.parts[0]).toMatchObject({ ref: 'R1', lcsc: 'C25804', specs: { tolerance: { raw: '1%', value: 1 }, power: { raw: '0.1W', value: 0.1 } } });
    } finally {
      await t.cleanup();
    }
  }, 180_000);

  it('parts check exits 0 for a complete manifest and 1 for wrong data, naming it', async () => {
    const t = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: t.repo, installHooks: false });
      const part = (ref: string, value: string, mpn: string, lcsc: string) => ({
        ref, value, manufacturer: 'Yageo', mpn, footprint: 'Resistor_SMD:R_0603_1608Metric',
        suppliers: [{ supplier: 'lcsc', partNumber: lcsc }], alternates: [{ manufacturer: 'Vishay', mpn: `ALT-${ref}` }],
        specs: { type: 'general', resistance: value, tolerance: '1%', power: '0.1W', composition: 'thick' }, verified: true,
      });
      const manifest = flat({
        version: 2,
        parts: [
          part('R1', '10k', 'RC0603FR-0710KL', 'C25804'),
          part('R2', '1k', 'RC0603FR-071KL', 'C21190'),
          { ref: 'U1', value: 'ESP32-S3-MINI', category: 'ic', manufacturer: 'Espressif', mpn: 'ESP32-S3-MINI-1-N8', footprint: 'RF_Module:ESP32-S3-MINI-1', suppliers: [{ supplier: 'lcsc', partNumber: 'C2913202' }], singleSource: 'module', verified: true },
        ],
      }) as unknown as { components: Record<string, { specs?: object }> };
      const file = path.join(t.repo, 'docs', 'parts.intent.json');
      await writeFile(file, JSON.stringify(manifest, null, 2));
      expect((await cli(t.repo, ['parts', 'render'])).exitCode).toBe(0);
      const good = await cli(t.repo, ['parts', 'check']);
      expect(good.exitCode).toBe(0);
      expect(good.stdout).toMatch(/3 part\(s\), complete/);
      expect((await cli(t.repo, ['export', 'bom', '--supplier', 'mouser'])).exitCode).toBe(0);

      manifest.components['RC0603FR-0710KL']!.specs = { type: 'general', resistance: '10k', tolerance: '1%', power: '0.1W', composition: 'thick', volatge: '50V' };
      await writeFile(file, JSON.stringify(manifest, null, 2));
      await cli(t.repo, ['parts', 'render']);
      const bad = await cli(t.repo, ['parts', 'check']);
      expect(bad.exitCode).toBe(1);
      expect(bad.stdout).toMatch(/R1: "specs\.volatge" is not a resistor field \(did you mean "voltage"\?\)/);
      const exp = await cli(t.repo, ['export', 'bom', '--supplier', 'mouser', '--allow-incomplete']);
      expect(exp.exitCode).toBe(1);
      expect(exp.stderr).toMatch(/--allow-incomplete does not skip these/);
    } finally {
      await t.cleanup();
    }
  }, 180_000);

  // a complete resistor, its part data on the entry (flat() moves it to a component)
  const resistor = (ref: string, value: string, mpn: string, lcsc: string) => ({
    ref, value, manufacturer: 'Yageo', mpn, footprint: 'Resistor_SMD:R_0603_1608Metric',
    suppliers: [{ supplier: 'lcsc', partNumber: lcsc }], alternates: [{ manufacturer: 'Vishay', mpn: `ALT-${ref}` }],
    specs: { type: 'general', resistance: value, tolerance: '1%', power: '0.1W', composition: 'thick' }, verified: true,
  });

  it('parts import stops on one MPN with two LCSC numbers, naming both refdes and both numbers, and writes nothing', async () => {
    const t = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: t.repo, installHooks: false });
      await writeFile(path.join(t.repo, 'docs', 'BOM.md'), `| Refdes | Value | Footprint | MPN | Manufacturer | LCSC |
|---|---|---|---|---|---|
| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C25804 |
| R2 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C99999 |
`);
      const imp = await cli(t.repo, ['parts', 'import']);
      expect(imp.exitCode).toBe(1);
      expect(imp.stderr).toMatch(/nothing was written/);
      for (const word of ['R1', 'R2', 'C25804', 'C99999']) expect(imp.stderr).toContain(word);
      expect(existsSync(path.join(t.repo, 'docs', 'parts.intent.json'))).toBe(false);
    } finally {
      await t.cleanup();
    }
  }, 180_000);

  it('parts check passes a manifest whose only finding is a warning, and prints it; a complete manifest exports with --allow-incomplete and no INCOMPLETE line', async () => {
    const t = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: t.repo, installHooks: false });
      const file = path.join(t.repo, 'docs', 'parts.intent.json');
      // MPNs that differ only in 0 and O: suspicious, not wrong
      await writeFile(file, JSON.stringify(flat({ version: 2, parts: [resistor('R1', '1k', 'RC0603FR-071KL', 'C21190'), resistor('R2', '1k', 'RC0603FR-O71KL', 'C99999')] }), null, 2));
      const check = await cli(t.repo, ['parts', 'check']);
      expect(check.exitCode).toBe(0);
      expect(check.stdout).toMatch(/1 thing\(s\) to check \(block nothing\):/);
      expect(check.stdout).toMatch(/component "RC0603FR-071KL" \(R1\) and component "RC0603FR-O71KL" \(R2\) have MPNs that differ only in O\/0 or I\/1\/L/);

      // the fixture board, complete and drift-clean once rendered
      const U1 = { ref: 'U1', value: 'ESP32-S3-MINI', category: 'ic', manufacturer: 'Espressif', mpn: 'ESP32-S3-MINI-1-N8', footprint: 'RF_Module:ESP32-S3-MINI-1', suppliers: [{ supplier: 'lcsc', partNumber: 'C2913202' }], singleSource: 'module', verified: true };
      await writeFile(file, JSON.stringify(flat({ version: 2, parts: [resistor('R1', '10k', 'RC0603FR-0710KL', 'C25804'), resistor('R2', '1k', 'RC0603FR-071KL', 'C21190'), U1] }), null, 2));
      expect((await cli(t.repo, ['parts', 'render'])).exitCode).toBe(0);
      expect((await cli(t.repo, ['parts', 'check'])).stdout).toMatch(/3 part\(s\), complete/);
      const exp = await cli(t.repo, ['export', 'bom', '--supplier', 'mouser', '--allow-incomplete']);
      expect(exp.exitCode).toBe(0);
      expect(exp.stderr).not.toMatch(/INCOMPLETE/);
      expect(exp.stdout).toMatch(/wrote outputs\/mouser-bom\.csv/);
    } finally {
      await t.cleanup();
    }
  }, 180_000);

  it('parts schema piped into a reader that stops early exits 0 with nothing on stderr', async () => {
    // the schema is larger than a pipe buffer, so closing the reader after one chunk raises EPIPE in the writer
    const child = execa('npx', ['tsx', 'src/cli.ts', 'parts', 'schema'], { cwd: ROOT, reject: false, buffer: { stdout: false } });
    child.stdout!.once('data', () => child.stdout!.destroy());
    const done = await child;
    expect(done.exitCode).toBe(0);
    expect(done.stderr).toBe('');
  });

  describe('output through a pipe', () => {
    // 1500 entries of one resistor with an unreadable power: --json carries a record per entry, over 1 MB
    const big = async (repo: string) => {
      await runInit({ repoRoot: repo, installHooks: false });
      const parts = Array.from({ length: 1500 }, (_, i) => ({ ref: `R${i + 1}`, component: 'A', value: '10k' }));
      await writeFile(path.join(repo, 'docs', 'parts.intent.json'), JSON.stringify({ version: 2, components: { A: { category: 'resistor', specs: { power: 'a lot' } } }, parts }));
    };

    it('--json output larger than the pipe buffer arrives whole, with its exit code', async () => {
      const t = await tempFixtureRepo();
      try {
        await big(t.repo);
        const run = await cli(t.repo, ['--json', 'parts', 'check']);
        expect(run.stdout.length).toBeGreaterThan(1_000_000);
        const report = JSON.parse(run.stdout) as { parts: unknown[] };
        expect(report).toMatchObject({ ok: false });
        expect(run.exitCode).toBe(1);
      } finally {
        await t.cleanup();
      }
    }, 120_000);

    it('a verdict cut short by its reader still exits non-zero; only parts schema treats that as done', async () => {
      const t = await tempFixtureRepo();
      try {
        await big(t.repo);
        const child = cli(t.repo, ['--json', 'parts', 'check']);
        child.stdout!.once('data', () => child.stdout!.destroy());
        expect((await child).exitCode).not.toBe(0);
      } finally {
        await t.cleanup();
      }
    }, 120_000);
  });
});
