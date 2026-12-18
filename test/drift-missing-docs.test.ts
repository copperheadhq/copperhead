import { describe, it, expect } from 'vitest';
import { readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { checkDrift, type DriftMismatch } from '../src/memory/drift.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

/** The open-key fixture after `init` (docs in sync), handed to `mutate` before drift is checked. */
async function driftAfter(mutate: (ctx: { repo: string; docs: string }) => Promise<void>, requireDocs = true): Promise<DriftMismatch[]> {
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    await runInit({ repoRoot: repo, installHooks: false });
    const cfg = JSON.parse(await readFile(path.join(repo, '.copperhead', 'config.json'), 'utf8')) as { docs: string; schematic: string };
    await mutate({ repo, docs: path.join(repo, cfg.docs) });
    return await checkDrift(repo, cfg.docs, cfg.schematic, { requireDocs });
  } finally {
    await cleanup();
  }
}

describe('check does not call missing or empty docs verified (#552, #582)', () => {
  it('control: freshly initialised docs report no drift', async () => {
    expect(await driftAfter(async () => {})).toEqual([]);
  });

  it('reports a missing BOM.md when the schematic has symbols', async () => {
    const drift = await driftAfter(({ docs }) => rm(path.join(docs, 'BOM.md')));
    expect(drift).toHaveLength(1);
    expect(drift[0]!.doc).toBe('BOM.md');
    expect(drift[0]!.actual).toMatch(/not found/);
  });

  it('reports a missing PINOUT.md when the schematic has symbols', async () => {
    const drift = await driftAfter(({ docs }) => rm(path.join(docs, 'PINOUT.md')));
    expect(drift).toHaveLength(1);
    expect(drift[0]!.doc).toBe('PINOUT.md');
    expect(drift[0]!.actual).toMatch(/not found/);
  });

  it('reports both when the docs directory is not there (a mistyped config)', async () => {
    const drift = await driftAfter(({ docs }) => rm(docs, { recursive: true, force: true }));
    expect(drift.map((m) => m.doc).sort()).toEqual(['BOM.md', 'PINOUT.md']);
  });

  it('reports a PINOUT.md table whose pin rows were all removed', async () => {
    const drift = await driftAfter(async ({ docs }) => {
      const p = path.join(docs, 'PINOUT.md');
      const kept = (await readFile(p, 'utf8')).split('\n').filter((l) => !/^\|\s*[A-Z]+\d+\s*\|/.test(l));
      await writeFile(p, kept.join('\n'));
    });
    expect(drift).toHaveLength(1);
    expect(drift[0]!.doc).toBe('PINOUT.md');
    expect(drift[0]!.actual).toMatch(/no pin rows|pin assignments/);
  });

  it('reports a PINOUT.md pin table that holds only blank rows', async () => {
    const drift = await driftAfter(async ({ docs }) => {
      const p = path.join(docs, 'PINOUT.md');
      const kept = (await readFile(p, 'utf8')).split('\n').map((l) => (/^\|\s*[A-Z]+\d+\s*\|/.test(l) ? '| | | | | |' : l));
      await writeFile(p, kept.join('\n'));
    });
    expect(drift).toHaveLength(1);
    expect(drift[0]!.doc).toBe('PINOUT.md');
    expect(drift[0]!.actual).toMatch(/no pin rows/);
  });

  it('leaves the create pipeline alone: without requireDocs a missing PINOUT.md or a bare pin table is not drift', async () => {
    expect(await driftAfter(({ docs }) => rm(path.join(docs, 'PINOUT.md')), false)).toEqual([]);
    expect(await driftAfter(({ docs }) => rm(path.join(docs, 'BOM.md')), false)).toEqual([]);
  });

  it('still lets a schematic with no symbols pass with no docs (the bootstrap state)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const cfg = JSON.parse(await readFile(path.join(repo, '.copperhead', 'config.json'), 'utf8')) as { docs: string };
      await rm(path.join(repo, cfg.docs), { recursive: true, force: true });
      await writeFile(path.join(repo, 'empty.kicad_sch'), '(kicad_sch (version 20231120) (generator "eeschema") (uuid 00000000-0000-0000-0000-000000000001) (paper "A4") (lib_symbols))\n');
      expect(await checkDrift(repo, cfg.docs, 'empty.kicad_sch', { requireDocs: true })).toEqual([]);
    } finally {
      await cleanup();
    }
  });
});
