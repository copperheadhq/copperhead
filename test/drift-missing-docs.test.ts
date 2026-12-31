import { describe, it, expect } from 'vitest';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runInit } from '../src/memory/scaffold.js';
import { runCheck } from '../src/commands/check.js';
import { checkDrift } from '../src/memory/drift.js';
import { STAGES } from '../src/commands/create.js';
import { runExportBom } from '../src/commands/export.js';
import { tempFixtureRepo } from './helpers.js';

const SCH = 'hardware/open-key.kicad_sch';

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    await runInit({ repoRoot: repo });
    await fn(repo);
  } finally {
    await cleanup();
  }
}

describe('drift: a doc table that is not there', () => {
  for (const doc of ['BOM.md', 'PINOUT.md']) {
    it(`reports a missing ${doc} when the schematic has symbols, and check fails`, () =>
      withRepo(async (repo) => {
        await rm(path.join(repo, 'docs', doc));
        const drift = await checkDrift(repo, 'docs/', SCH);
        expect(drift).toHaveLength(1);
        expect(drift[0]).toMatchObject({ doc, actual: `docs/${doc} not found (run copperhead init to scaffold it)` });
        expect((await runCheck(repo, () => {})).ok).toBe(false);
      }));
  }

  it('stays silent for a schematic with no symbols yet (bootstrap)', () =>
    withRepo(async (repo) => {
      await writeFile(path.join(repo, SCH), '(kicad_sch (version 20250114) (generator "test"))\n');
      expect(await checkDrift(repo, 'dcos/', SCH)).toEqual([]);
    }));

  it('lists a missing BOM.md once when a parts manifest already reports it', () =>
    withRepo(async (repo) => {
      const manifest = { version: 1, parts: [{ ref: 'R1', value: '10k', package: '0603', group: 'MCU', mpn: 'RC0603FR-0710KL', verified: true }] };
      await writeFile(path.join(repo, 'docs', 'parts.intent.json'), JSON.stringify(manifest));
      await rm(path.join(repo, 'docs', 'BOM.md'));
      const bom = (await checkDrift(repo, 'docs/', SCH)).filter((m) => m.doc === 'BOM.md');
      expect(bom).toHaveLength(1);
      expect(bom[0]!.actual).toContain('run draft_bom');
    }));

  it('reports both tables when the docs directory is mistyped', () =>
    withRepo(async (repo) => {
      const drift = await checkDrift(repo, 'dcos/', SCH);
      expect(drift.map((m) => m.actual)).toEqual(
        ['BOM.md', 'PINOUT.md'].map((d) => `dcos/${d} not found (run copperhead init to scaffold it)`),
      );
    }));

  it('does not stop export bom when only PINOUT.md is missing', () =>
    withRepo(async (repo) => {
      await rm(path.join(repo, 'docs', 'PINOUT.md'));
      const opts = { repoRoot: repo, supplier: 'digikey', boards: 1, spares: 10, includeUnverified: true } as const;
      await expect(runExportBom(opts)).resolves.toBeDefined();
    }));
});

describe('the create schematic stage', () => {
  it('tells the agent to create PINOUT.md, which nothing else writes before it', () => {
    const stage = STAGES.find((s) => s.name === 'schematic')!;
    expect(stage.prompt('', 'docs/')).toContain('write docs/PINOUT.md (create it if absent)');
    expect(stage.prompt('', 'hw-docs/')).toContain('write hw-docs/PINOUT.md (create it if absent)');
  });
});
