import { describe, it, expect } from 'vitest';
import { readFile, writeFile, rm, mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { runInit, InitError } from '../src/memory/scaffold.js';
import { loadConfig } from '../src/config.js';
import { tempFixtureRepo } from './helpers.js';

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    await fn(repo);
  } finally {
    await cleanup();
  }
}

/** Copy the fixture schematic and board to other repo-relative paths. */
async function place(repo: string, sch: string | null, pcb: string | null): Promise<void> {
  for (const [rel, ext] of [[sch, 'kicad_sch'], [pcb, 'kicad_pcb']] as const) {
    if (!rel) continue;
    await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await copyFile(path.join(repo, 'hardware', `open-key.${ext}`), path.join(repo, rel));
  }
}

async function detected(repo: string): Promise<[string | null, string | null]> {
  await runInit({ repoRoot: repo });
  const c = await loadConfig(repo);
  return [c.schematic, c.board];
}

describe('copperhead init: which KiCad files it picks', () => {
  it('picks the root sheet of the project, not a child sheet that sorts first', () =>
    withRepo(async (repo) => {
      await writeFile(path.join(repo, 'hardware', 'open-key.kicad_pro'), '{}\n');
      await place(repo, 'hardware/amplifier.kicad_sch', null);
      expect(await detected(repo)).toEqual(['hardware/open-key.kicad_sch', 'hardware/open-key.kicad_pcb']);
    }));

  it('without a project file, prefers the sheet that has a board of the same name', () =>
    withRepo(async (repo) => {
      await rm(path.join(repo, 'hardware', 'open-key.kicad_pro'));
      await place(repo, 'hardware/amplifier.kicad_sch', null);
      expect(await detected(repo)).toEqual(['hardware/open-key.kicad_sch', 'hardware/open-key.kicad_pcb']);
    }));

  it('without a project or board, picks the sheet no other sheet includes', () =>
    withRepo(async (repo) => {
      const text = await readFile(path.join(repo, 'hardware', 'open-key.kicad_sch'), 'utf8');
      await rm(path.join(repo, 'hardware'), { recursive: true });
      await mkdir(path.join(repo, 'hw'));
      await writeFile(path.join(repo, 'hw', 'amplifier.kicad_sch'), text);
      const sheet = '(sheet (at 10 10) (property "Sheetname" "amp") (property "Sheetfile" "amplifier.kicad_sch"))';
      await writeFile(path.join(repo, 'hw', 'main.kicad_sch'), text.replace(/\)\s*$/, `${sheet})\n`));
      expect(await detected(repo)).toEqual(['hw/main.kicad_sch', null]);
    }));

  it('never picks KiCad autosave files', () =>
    withRepo(async (repo) => {
      await place(repo, 'hardware/_autosave-open-key.kicad_sch', 'hardware/_autosave-open-key.kicad_pcb');
      expect(await detected(repo)).toEqual(['hardware/open-key.kicad_sch', 'hardware/open-key.kicad_pcb']);
    }));

  it('finds no schematic when only an autosave copy exists', () =>
    withRepo(async (repo) => {
      await rm(path.join(repo, 'hardware'), { recursive: true });
      await mkdir(path.join(repo, 'hw'));
      await writeFile(path.join(repo, 'hw', '_autosave-main.kicad_sch'), '(kicad_sch)\n');
      await expect(runInit({ repoRoot: repo })).rejects.toThrow(InitError);
    }));

  it('never pairs a schematic with another project board', () =>
    withRepo(async (repo) => {
      await place(repo, 'alpha/alpha.kicad_sch', null);
      await writeFile(path.join(repo, 'alpha', 'alpha.kicad_pro'), '{}\n');
      await writeFile(path.join(repo, 'hardware', 'open-key.kicad_pro'), '{}\n');
      expect(await detected(repo)).toEqual(['alpha/alpha.kicad_sch', null]);
    }));

  it('still pairs a lone schematic and a lone board kept in separate directories', () =>
    withRepo(async (repo) => {
      await place(repo, 'sch/main.kicad_sch', 'pcb/board.kicad_pcb');
      await rm(path.join(repo, 'hardware'), { recursive: true });
      expect(await detected(repo)).toEqual(['sch/main.kicad_sch', 'pcb/board.kicad_pcb']);
    }));

  it('re-running init keeps a hand-corrected schematic and board', () =>
    withRepo(async (repo) => {
      await runInit({ repoRoot: repo });
      await place(repo, 'rev2/other.kicad_sch', 'rev2/other.kicad_pcb');
      const cfg = path.join(repo, '.copperhead', 'config.json');
      const raw = JSON.parse(await readFile(cfg, 'utf8'));
      await writeFile(cfg, JSON.stringify({ ...raw, schematic: 'rev2/other.kicad_sch', board: 'rev2/other.kicad_pcb' }));
      expect(await detected(repo)).toEqual(['rev2/other.kicad_sch', 'rev2/other.kicad_pcb']);
    }));

  it('re-running init keeps a board the user set to null', () =>
    withRepo(async (repo) => {
      await runInit({ repoRoot: repo });
      const cfg = path.join(repo, '.copperhead', 'config.json');
      const raw = JSON.parse(await readFile(cfg, 'utf8'));
      await writeFile(cfg, JSON.stringify({ ...raw, board: null }));
      expect(await detected(repo)).toEqual(['hardware/open-key.kicad_sch', null]);
      await runInit({ repoRoot: repo, searchPath: '.' });
      expect((await loadConfig(repo)).board).toBe('hardware/open-key.kicad_pcb');
    }));

  it('re-detects when the configured schematic points outside the repo', () =>
    withRepo(async (repo) => {
      await runInit({ repoRoot: repo });
      const cfg = path.join(repo, '.copperhead', 'config.json');
      const raw = JSON.parse(await readFile(cfg, 'utf8'));
      await writeFile(cfg, JSON.stringify({ ...raw, schematic: '../elsewhere.kicad_sch' }));
      expect((await detected(repo))[0]).toBe('hardware/open-key.kicad_sch');
    }));

  it('re-detects when --path is given, or the configured schematic is gone', () =>
    withRepo(async (repo) => {
      await place(repo, 'rev2/other.kicad_sch', 'rev2/other.kicad_pcb');
      await runInit({ repoRoot: repo, searchPath: 'rev2' });
      expect((await loadConfig(repo)).schematic).toBe('rev2/other.kicad_sch');
      await rm(path.join(repo, 'rev2'), { recursive: true });
      expect((await detected(repo))[0]).toBe('hardware/open-key.kicad_sch');
    }));

  it('keeps the configured board when the configured schematic is gone', () =>
    withRepo(async (repo) => {
      await rm(path.join(repo, 'hardware'), { recursive: true, force: true });
      const fixture = await tempFixtureRepo();
      for (const [rel, ext] of [['new.kicad_sch', 'kicad_sch'], ['x/other.kicad_sch', 'kicad_sch'], ['main.kicad_pcb', 'kicad_pcb']] as const) {
        await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
        await copyFile(path.join(fixture.repo, 'hardware', `open-key.${ext}`), path.join(repo, rel));
      }
      await fixture.cleanup();
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ schematic: 'old.kicad_sch', board: 'main.kicad_pcb' }));
      expect(await detected(repo)).toEqual(['new.kicad_sch', 'main.kicad_pcb']);
    }));

  it('fills the board for a config that names a schematic and has no board key', () =>
    withRepo(async (repo) => {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ schematic: 'hardware/open-key.kicad_sch' }));
      expect(await detected(repo)).toEqual(['hardware/open-key.kicad_sch', 'hardware/open-key.kicad_pcb']);
    }));
});
