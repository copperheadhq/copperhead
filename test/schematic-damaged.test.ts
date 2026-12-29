import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { fileURLToPath } from 'node:url';
import { listSymbols, pinNets } from '../src/kicad/sexp.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCH = 'hardware/open-key.kicad_sch';

/** The three ways a schematic reaches the reader damaged: a save cut off part
 * way, a closing parenthesis lost, and an unresolved git merge. KiCad itself
 * refuses all three, so an answer built from what happened to parse is wrong. */
const DAMAGE: Array<{ what: string; apply: (text: string) => string; message: RegExp }> = [
  { what: 'a save cut off part way', apply: (t) => t.slice(0, Math.floor(t.length * 0.6)), message: /unbalanced/ },
  { what: 'the final parenthesis missing', apply: (t) => t.replace(/\)\s*$/, ''), message: /unbalanced/ },
  {
    what: 'unresolved merge conflict markers',
    apply: (t) => t.replace(/\)\s*$/, '<<<<<<< HEAD\n=======\n>>>>>>> feature\n)\n'),
    message: /merge conflict marker at line \d+/,
  },
];

const cli = (repo: string, ...args: string[]) =>
  execa(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--repo', repo, ...args], {
    cwd: ROOT,
    reject: false,
    env: { NO_COLOR: '1' },
  });

/** What `init` creates. Refusing a schematic has to leave every part of it absent. */
const INIT_OUTPUT = ['docs', '.copperhead', path.join('.git', 'hooks', 'pre-commit')];
const expectNothingWritten = (repo: string): void => {
  for (const rel of INIT_OUTPUT) expect(existsSync(path.join(repo, rel)), rel).toBe(false);
};

describe('reading a damaged schematic', () => {
  it('still reads the intact fixture', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, SCH);
      await expect(listSymbols(sch)).resolves.toBeDefined();
      await expect(pinNets(sch)).resolves.toBeDefined();
    } finally {
      await cleanup();
    }
  });

  for (const { what, apply, message } of DAMAGE) {
    it(`refuses a schematic with ${what} instead of answering from what parsed`, async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      try {
        const sch = path.join(repo, SCH);
        await writeFile(sch, apply(await readFile(sch, 'utf8')));
        await expect(listSymbols(sch)).rejects.toThrow(/not a KiCad s-expression file/);
        await expect(listSymbols(sch)).rejects.toThrow(message);
        await expect(pinNets(sch)).rejects.toThrow(message);
      } finally {
        await cleanup();
      }
    });
  }

  it('counts parentheses outside quoted strings only', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sch-'));
    try {
      const sch = path.join(dir, 'a.kicad_sch');
      await writeFile(sch, '(kicad_sch (version 20231120)\n  (text "a ) b ( c <<<<<<< d" (at 0 0 0))\n)\n');
      await expect(listSymbols(sch)).resolves.toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('names the sub-sheet that is damaged', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const hardware = path.join(repo, 'hardware');
      const root = path.join(hardware, 'open-key.kicad_sch');
      const source = await readFile(root, 'utf8');
      await writeFile(
        root,
        source.slice(0, source.lastIndexOf(')')) +
          '(sheet (property "Sheetname" "Sub") (property "Sheetfile" "sub.kicad_sch"))\n)',
      );
      await writeFile(path.join(hardware, 'sub.kicad_sch'), '(kicad_sch (version 20231120) (title_block');
      await expect(listSymbols(root)).rejects.toThrow(/sub\.kicad_sch/);
      await expect(listSymbols(root)).rejects.toThrow(/unbalanced/);
    } finally {
      await cleanup();
    }
  });
});

describe('init on a damaged schematic', () => {
  for (const { what, apply, message } of DAMAGE) {
    it(`refuses a schematic with ${what} and writes nothing`, async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      try {
        const sch = path.join(repo, SCH);
        await writeFile(sch, apply(await readFile(sch, 'utf8')));
        const init = runInit({ repoRoot: repo });
        await expect(init).rejects.toThrow(/not a KiCad s-expression file/);
        await expect(init).rejects.toThrow(message);
        expectNothingWritten(repo);
      } finally {
        await cleanup();
      }
    });
  }

  it('keeps the docs of an earlier run when the schematic is damaged later', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, SCH);
      const text = await readFile(sch, 'utf8');
      await runInit({ repoRoot: repo });
      const generated = ['docs/BOM.md', 'docs/PINOUT.md', '.copperhead/config.json'].map((f) => path.join(repo, f));
      const read = () => Promise.all(generated.map((f) => readFile(f, 'utf8')));
      const before = await read();
      for (const { apply, message } of DAMAGE) {
        await writeFile(sch, apply(text));
        await expect(runInit({ repoRoot: repo })).rejects.toThrow(message);
        expect(await read()).toEqual(before);
      }
    } finally {
      await cleanup();
    }
  });
});

describe('copperhead on a damaged schematic (CLI)', () => {
  it('explain exits 1 and says why, in plain and JSON form', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ schematic: SCH, docs: 'docs/' }));
      const sch = path.join(repo, SCH);
      await writeFile(sch, DAMAGE[0]!.apply(await readFile(sch, 'utf8')));
      const plain = await cli(repo, 'explain', 'U1');
      expect(plain.exitCode).toBe(1);
      expect(plain.stderr).toMatch(/not a KiCad s-expression file: .*open-key\.kicad_sch/);
      expect(plain.stderr).toMatch(/unbalanced/);
      const json = await cli(repo, '--json', 'explain', 'U1');
      expect(json.exitCode).toBe(1);
      expect(JSON.parse(json.stdout)).toMatchObject({ ok: false });
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('score schematic exits 1 on each kind of damage instead of printing a score', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, SCH);
      const text = await readFile(sch, 'utf8');
      for (const { apply, message } of DAMAGE) {
        await writeFile(sch, apply(text));
        const res = await cli(repo, 'score', 'schematic', '--file', sch);
        expect(res.exitCode).toBe(1);
        expect(`${res.stdout}\n${res.stderr}`).toMatch(message);
        expect(res.stdout).not.toMatch(/score: \d/);
      }
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('init exits 1 on each kind of damage, says why and writes nothing', async () => {
    for (const { apply, message } of DAMAGE) {
      const { repo, cleanup } = await tempFixtureRepo();
      try {
        const sch = path.join(repo, SCH);
        await writeFile(sch, apply(await readFile(sch, 'utf8')));
        // init asks for kicad-cli first, so this needs it on PATH like the rest of the suite
        const res = await cli(repo, 'init');
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toMatch(/not a KiCad s-expression file: .*open-key\.kicad_sch/);
        expect(res.stderr).toMatch(message);
        expect(res.stdout).not.toMatch(/created/);
        expectNothingWritten(repo);
      } finally {
        await cleanup();
      }
    }
  }, 120_000);
});
