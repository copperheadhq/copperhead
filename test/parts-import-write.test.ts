import { describe, it, expect, afterEach, vi } from 'vitest';

// wrapped so a test can fail only the BOM.md rename, after the manifest's has landed, or only the restore
vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  return { ...m, rename: vi.fn(m.rename), copyFile: vi.fn(m.copyFile) };
});
import { copyFile, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runPartsImport } from '../src/commands/parts.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

const BOM = `| Refdes | Value | Footprint | MPN | Manufacturer | LCSC |
|---|---|---|---|---|---|
| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | Yageo | C25804 |
`;

const V1 = `${JSON.stringify({ version: 1, parts: [{ ref: 'R1', value: '10k', footprint: 'Resistor_SMD:R_0603_1608Metric', mpn: 'RC0603FR-0710KL' }] }, null, 2)}\n`;

describe('parts import writes both files or neither (AC-19.21)', () => {
  let cleanup: (() => Promise<void>) | null = null;
  afterEach(async () => {
    vi.mocked(rename).mockReset();
    vi.mocked(copyFile).mockReset();
    if (cleanup) await cleanup();
    cleanup = null;
  });

  async function repo(files: Record<string, string>): Promise<string> {
    const t = await tempFixtureRepo();
    cleanup = t.cleanup;
    await runInit({ repoRoot: t.repo, installHooks: false });
    for (const [rel, text] of Object.entries(files)) await writeFile(path.join(t.repo, rel), text);
    return t.repo;
  }

  async function failBomRename(): Promise<void> {
    const real = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to).endsWith('BOM.md')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return real(from, to);
    });
  }

  it('removes the new manifest when the BOM.md rename fails and there was no manifest before', async () => {
    const r = await repo({ 'docs/BOM.md': BOM });
    await failBomRename();
    await expect(runPartsImport({ repoRoot: r })).rejects.toThrow(
      /could not write docs\/parts\.intent\.json and docs\/BOM\.md \(EBUSY.+\); the files it was replacing are kept at \.copperhead\/backups\/[^/]+\/BOM\.md$/,
    );
    expect(existsSync(path.join(r, 'docs', 'parts.intent.json'))).toBe(false);
    expect(await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8')).toBe(BOM);
    expect((await readdir(path.join(r, 'docs'))).filter((f) => f.endsWith('.copperhead-tmp'))).toEqual([]);
  });

  it('puts the version 1 manifest back when the BOM.md rename fails during an upgrade', async () => {
    const r = await repo({ 'docs/parts.intent.json': V1 });
    const bomBefore = await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8');
    await failBomRename();
    await expect(runPartsImport({ repoRoot: r })).rejects.toThrow(/could not write docs\/parts\.intent\.json and docs\/BOM\.md \(EBUSY/);
    expect(await readFile(path.join(r, 'docs', 'parts.intent.json'), 'utf8')).toBe(V1);
    expect(await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8')).toBe(bomBefore);
    // the restored pair imports cleanly once the file is free again
    vi.mocked(rename).mockReset();
    const real = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename;
    vi.mocked(rename).mockImplementation(real);
    await expect(runPartsImport({ repoRoot: r })).resolves.toMatchObject({ source: 'manifest-v1', written: true });
  });

  it('names the file left at the new version, and its backup, when putting it back fails too', async () => {
    const r = await repo({ 'docs/parts.intent.json': V1 });
    const bomBefore = await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8');
    await failBomRename();
    const real = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).copyFile;
    vi.mocked(copyFile).mockImplementation(async (from, to, mode) => {
      // the backup copy goes through; the copy back over docs/ does not
      if (String(to) === path.join(r, 'docs', 'parts.intent.json')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return real(from, to, mode);
    });
    const message = await runPartsImport({ repoRoot: r }).then(() => '', (e: Error) => e.message);
    expect(message).toMatch(/\(EBUSY.+\); the files it was replacing are kept at .+; docs\/parts\.intent\.json could not be put back and holds the new version$/);
    // what the message says is true: the new manifest is in place, the old one is in the backup it names
    expect(JSON.parse(await readFile(path.join(r, 'docs', 'parts.intent.json'), 'utf8'))).toMatchObject({ version: 2 });
    const backup = /\.copperhead\/backups\/[^/]+\/parts\.intent\.json/.exec(message)![0];
    expect(await readFile(path.join(r, backup), 'utf8')).toBe(V1);
    expect(await readFile(path.join(r, 'docs', 'BOM.md'), 'utf8')).toBe(bomBefore);
  });
});
