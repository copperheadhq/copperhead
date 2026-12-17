import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { fileURLToPath } from 'node:url';
import { pcbDiff, pcbTextconv } from '../src/commands/pcb.js';
import { listEnd } from '../src/kicad/spans.js';
import { boardText, importKicadBoard } from '../src/pcb-ir/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const BOARD = readFileSync(path.join(HERE, 'fixtures/pcb-ir/ldo.kicad_pcb'), 'utf8');

/** What git leaves when two branches moved the same footprint: both versions,
 * each one balanced on its own, between markers at the start of a line. Only
 * the markers give it away. */
const conflicted = (text: string): string => {
  const open = text.indexOf('(footprint');
  const start = text.lastIndexOf('\n', open) + 1;
  const end = listEnd(text, open);
  const ours = text.slice(start, end);
  const theirs = ours.replace('(at 10.78 10 90)', '(at 12 10 90)');
  return `${text.slice(0, start)}<<<<<<< HEAD\n${ours}\n=======\n${theirs}\n>>>>>>> feature${text.slice(end)}`;
};

/** The three ways a board reaches the reader damaged: a save cut off part way,
 * a closing parenthesis lost, and an unresolved git merge. KiCad itself refuses
 * all three, so a listing or a comparison built from what happened to parse is
 * wrong. */
const DAMAGE: Array<{ what: string; apply: (text: string) => string; message: RegExp }> = [
  { what: 'a save cut off part way', apply: (t) => t.slice(0, Math.floor(t.length * 0.6)), message: /unbalanced parentheses/ },
  { what: 'the final parenthesis missing', apply: (t) => t.replace(/\)\s*$/, ''), message: /unbalanced parentheses/ },
  { what: 'unresolved merge conflict markers', apply: conflicted, message: /merge conflict marker at line \d+/ },
];

/** A folder with the intact fixture as ok.kicad_pcb and the damaged one as bad.kicad_pcb. */
const boards = (apply: (text: string) => string): { dir: string; ok: string; bad: string } => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'board-damaged-'));
  const ok = path.join(dir, 'ok.kicad_pcb');
  const bad = path.join(dir, 'bad.kicad_pcb');
  writeFileSync(ok, BOARD);
  writeFileSync(bad, apply(BOARD));
  return { dir, ok, bad };
};

const cli = (...args: string[]) =>
  execa(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: ROOT, reject: false, env: { NO_COLOR: '1' } });

describe('the conflict fixture', () => {
  it('keeps the parentheses balanced, so only the markers can catch it', () => {
    const text = conflicted(BOARD);
    expect(text).not.toBe(BOARD);
    expect(text).toMatch(/^<<<<<<< HEAD$/m);
    expect(text).toMatch(/^=======$/m);
    expect(text).toMatch(/^>>>>>>> feature$/m);
    expect(text.split('(at 12 10 90)')).toHaveLength(2);
  });
});

describe('pcb textconv on a damaged board', () => {
  it('still prints the intact fixture', async () => {
    const { ok } = boards((t) => t);
    expect(await pcbTextconv(ok)).toMatch(/^footprint R1 /m);
  });

  for (const { what, apply, message } of DAMAGE) {
    it(`refuses a board with ${what} instead of printing what parsed`, async () => {
      const { bad } = boards(apply);
      await expect(pcbTextconv(bad)).rejects.toThrow(bad);
      await expect(pcbTextconv(bad)).rejects.toThrow(/not a KiCad board/);
      await expect(pcbTextconv(bad)).rejects.toThrow(message);
    });

    it(`refuses the text of a board with ${what} before it has a file name`, () => {
      expect(() => boardText(apply(BOARD))).toThrow(message);
    });
  }

  it('counts parentheses outside quoted strings only', () => {
    const text = '(kicad_pcb (version 20240108)\n  (gr_text "a ) b ( c <<<<<<< d" (at 0 0) (layer "F.SilkS"))\n)\n';
    expect(() => boardText(text)).not.toThrow();
  });

  it('names the line of the first conflict marker', () => {
    const text = conflicted(BOARD);
    const line = text.split('\n').findIndex((l) => l.startsWith('<<<<<<<')) + 1;
    expect(line).toBeGreaterThan(1);
    expect(() => boardText(text)).toThrow(`marker at line ${line}`);
  });

  it('refuses markers git made longer with conflict-marker-size, and not a line of fewer than seven', () => {
    const longer = conflicted(BOARD)
      .replace('<<<<<<< HEAD', `${'<'.repeat(10)} HEAD`)
      .replace('=======', '='.repeat(10))
      .replace('>>>>>>> feature', `${'>'.repeat(10)} feature`);
    expect(longer).toMatch(/^<{10} HEAD$/m);
    expect(() => boardText(longer)).toThrow(/merge conflict marker at line \d+/);
    expect(() => importKicadBoard(longer, { projectId: 'p', path: 'bad.kicad_pcb' })).toThrow(/merge conflict marker at line \d+/);
    expect(() => boardText('(kicad_pcb (version 20240108)\n<<<<<< six is no marker\n)\n')).not.toThrow();
  });

  it('reads a board saved with Windows line endings, and still refuses a damaged one', () => {
    const crlf = (text: string) => text.replace(/\n/g, '\r\n');
    expect(() => boardText(crlf(BOARD))).not.toThrow();
    expect(() => boardText(crlf(conflicted(BOARD)))).toThrow(/merge conflict marker at line \d+/);
    expect(() => boardText(crlf(BOARD.slice(0, Math.floor(BOARD.length * 0.6))))).toThrow(/unbalanced parentheses/);
  });

  it('still says what is missing when the file is no board at all', () => {
    expect(() => boardText('(kicad_sch (version 20231120)')).toThrow(/no kicad_pcb root/);
    expect(() => boardText('')).toThrow(/no kicad_pcb root/);
  });
});

describe('pcb diff on a damaged board', () => {
  it('still compares two intact boards', async () => {
    const { dir, ok } = boards((t) => t);
    const again = path.join(dir, 'again.kicad_pcb');
    writeFileSync(again, BOARD);
    const res = await pcbDiff(ok, again);
    expect(res.text.split('\n')[0]).toMatch(/: 0 changed$/);
  });

  for (const { what, apply, message } of DAMAGE) {
    it(`refuses a board with ${what} on either side and names the file`, async () => {
      const { ok, bad } = boards(apply);
      for (const [before, after] of [
        [bad, ok],
        [ok, bad],
      ] as const) {
        const res = pcbDiff(before, after);
        await expect(res).rejects.toThrow(bad);
        await expect(res).rejects.toThrow(/not a KiCad board/);
        await expect(res).rejects.toThrow(message);
      }
    });
  }

  it('names the revision when the committed board is the damaged one', async () => {
    for (const { apply, message } of DAMAGE) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'board-damaged-'));
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      git('init', '-q');
      writeFileSync(path.join(dir, 'board.kicad_pcb'), apply(BOARD));
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
      writeFileSync(path.join(dir, 'board.kicad_pcb'), BOARD);
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        const res = pcbDiff('HEAD:board.kicad_pcb', 'board.kicad_pcb');
        await expect(res).rejects.toThrow(/HEAD:board\.kicad_pcb/);
        await expect(res).rejects.toThrow(message);
      } finally {
        process.chdir(cwd);
      }
    }
  });
});

describe('copperhead pcb on a damaged board (CLI)', () => {
  it('textconv prints the intact board and exits 0', async () => {
    const { ok } = boards((t) => t);
    const res = await cli('pcb', 'textconv', ok);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/^footprint R1 /m);
  }, 60_000);

  it('textconv exits 1 on each kind of damage, prints no listing and says why', async () => {
    for (const { apply, message } of DAMAGE) {
      const { bad } = boards(apply);
      const res = await cli('pcb', 'textconv', bad);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain(bad);
      expect(res.stderr).toMatch(message);
    }
  }, 120_000);

  it('diff exits 1 on each kind of damage, prints no comparison and says why', async () => {
    for (const { apply, message } of DAMAGE) {
      const { ok, bad } = boards(apply);
      for (const args of [[bad, ok], [ok, bad], ['--json', bad, ok]]) {
        const res = await cli('pcb', 'diff', ...args);
        expect(res.exitCode).toBe(1);
        expect(res.stdout).toBe('');
        expect(res.stderr).toContain(bad);
        expect(res.stderr).toMatch(message);
      }
    }
  }, 180_000);
});
