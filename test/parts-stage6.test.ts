import { describe, it, expect, afterEach } from 'vitest';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { emitJlcpcbAfterOutputs } from '../src/commands/create.js';
import { runPartsRender } from '../src/commands/parts.js';
import { configPath } from '../src/config.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';
import { flat } from './helpers/flat-manifest.js';

// add-structured-part-specs, design D7 / supplier-bom-export "create stage 6
// never fails on part data": the stage-6 JLCPCB emit prints part data errors
// and an unparseable manifest, writes no file, removes an earlier one, and
// does not fail the stage. Driving runCreate to stage 6 needs five completed
// KiCad stages, so this exercises the stage-6 hook runCreate calls on both
// the finishing pass and a resume.

const PART = {
  ref: 'R1', value: '10k', category: 'resistor', manufacturer: 'Yageo', mpn: 'RC0603FR-0710KL', footprint: 'Resistor_SMD:R_0603_1608Metric',
  suppliers: [{ supplier: 'lcsc', partNumber: 'C25804' }], alternates: [{ manufacturer: 'Vishay', mpn: 'CRCW060310K0FKEA' }],
  specs: { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, verified: true,
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function repoWith(part: Record<string, unknown>, docs = 'docs'): Promise<string> {
  const t = await tempFixtureRepo();
  cleanup = t.cleanup;
  await runInit({ repoRoot: t.repo, installHooks: false });
  const file = configPath(t.repo);
  const config = JSON.parse(await readFile(file, 'utf8'));
  // no schematic: the stage-6 hook reads the manifest alone
  await writeFile(file, JSON.stringify({ ...config, schematic: null, docs }));
  if (docs !== 'docs') await rename(path.join(t.repo, 'docs'), path.join(t.repo, docs));
  await writeFile(path.join(t.repo, docs, 'parts.intent.json'), JSON.stringify(flat({ version: 2, parts: [part] }), null, 2));
  await runPartsRender(t.repo);
  return t.repo;
}

async function stage6(repoRoot: string): Promise<string[]> {
  const lines: string[] = [];
  // resolves (never rejects): a refusal here is printed, not a stage failure
  await expect(emitJlcpcbAfterOutputs('outputs', { repoRoot, log: (s) => lines.push(s) })).resolves.toBeUndefined();
  return lines;
}

describe('create stage 6 JLCPCB assembly BOM (design D7)', () => {
  it('writes the file from a manifest with no part data error', async () => {
    const repo = await repoWith(PART);
    const lines = await stage6(repo);
    expect(lines.join('\n')).toMatch(/emitted outputs\/jlcpcb-bom\.csv \(JLCPCB assembly BOM\)/);
    expect(await readFile(path.join(repo, 'outputs', 'jlcpcb-bom.csv'), 'utf8')).toContain('C25804');
  });

  it('on a part data error: prints each error, writes no file, removes an earlier one, and does not fail the stage', async () => {
    const repo = await repoWith(PART);
    await stage6(repo);
    const csv = path.join(repo, 'outputs', 'jlcpcb-bom.csv');
    expect(existsSync(csv)).toBe(true);
    await writeFile(path.join(repo, 'docs', 'parts.intent.json'), JSON.stringify(flat({ version: 2, parts: [{ ...PART, specs: { ...PART.specs, power: 'a lot' } }] }), null, 2));
    const lines = await stage6(repo);
    const out = lines.join('\n');
    expect(out).toMatch(/no JLCPCB assembly BOM: docs\/parts\.intent\.json has 1 part data error\(s\); fix them, then run `copperhead export bom --supplier jlcpcb`/);
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}- R1: specs\.power/));
    expect(out).not.toMatch(/emitted/);
    expect(existsSync(csv)).toBe(false);
  });

  it('on an unparseable manifest: prints the problem, writes no file (no fall back to BOM.md), removes an earlier one, and does not fail the stage', async () => {
    const repo = await repoWith(PART);
    await stage6(repo);
    const csv = path.join(repo, 'outputs', 'jlcpcb-bom.csv');
    expect(existsSync(csv)).toBe(true);
    await writeFile(path.join(repo, 'docs', 'parts.intent.json'), '{bad');
    const lines = await stage6(repo);
    expect(lines.join('\n')).toMatch(/no JLCPCB assembly BOM: docs\/parts\.intent\.json is not a valid parts manifest; fix it \(`copperhead parts check` lists every finding\)/);
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}- \S/));
    expect(existsSync(path.join(repo, 'docs', 'BOM.md'))).toBe(true);
    expect(existsSync(csv)).toBe(false);
  });

  it('names the manifest under the configured docs directory', async () => {
    const repo = await repoWith({ ...PART, specs: { ...PART.specs, power: 'a lot' } }, 'design');
    const out = (await stage6(repo)).join('\n');
    expect(out).toMatch(/no JLCPCB assembly BOM: design\/parts\.intent\.json has 1 part data error\(s\)/);
    expect(out).not.toMatch(/docs\//);
  });

  it('is a no-op for every stage but outputs', async () => {
    const repo = await repoWith({ ...PART, specs: { ...PART.specs, power: 'a lot' } });
    const lines: string[] = [];
    await emitJlcpcbAfterOutputs('layout', { repoRoot: repo, log: (s) => lines.push(s) });
    expect(lines).toEqual([]);
  });

  it('with neither a manifest nor a BOM.md, writes nothing and says nothing', async () => {
    const repo = await repoWith(PART);
    await rm(path.join(repo, 'docs', 'parts.intent.json'));
    await rm(path.join(repo, 'docs', 'BOM.md'), { force: true });
    expect(await stage6(repo)).toEqual([]);
    expect(existsSync(path.join(repo, 'outputs', 'jlcpcb-bom.csv'))).toBe(false);
  });
});
