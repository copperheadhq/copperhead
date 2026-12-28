import { describe, it, expect, vi } from 'vitest';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runAgentLoop } from '../src/agent/loop.js';
import type { Provider } from '../src/agent/types.js';
import { restore, snapshot } from '../src/util/git.js';
import { tempFixtureRepo } from './helpers.js';

// `git clean -fd` exits 1 when it cannot remove a path, after removing what it
// could. restore() ran it before putting the user's uncommitted work back, so a
// single path it could not remove (a directory unpacked read-only, which Go's
// module cache and many archives leave) ended the rollback with that work held
// only by two unreferenced objects, gone with the process. A read-only
// directory holding a file is the portable way to make `git clean` fail, so
// these tests skip where directory modes are not enforced (Windows, root).
const enforcesDirModes = process.platform !== 'win32' && process.getuid?.() !== 0;

const SCH = path.join('hardware', 'open-key.kicad_sch');
const READ_ONLY_DIR = path.join('vendor', 'datasheets');

/** The user's tree before a run: a hand edit, a file not added yet, and a read-only directory. Returns the edited schematic. */
async function seedUserWork(repo: string): Promise<string> {
  const sch = path.join(repo, SCH);
  const edited = (await readFile(sch, 'utf8')).replace('KEY_DAH', 'KEY_EDITED');
  await writeFile(sch, edited, 'utf8');
  await writeFile(path.join(repo, 'hand-written-notes.md'), 'do not lose me\n', 'utf8');
  await mkdir(path.join(repo, READ_ONLY_DIR), { recursive: true });
  await writeFile(path.join(repo, READ_ONLY_DIR, 'part.txt'), 'a datasheet extract\n', 'utf8');
  await chmod(path.join(repo, READ_ONLY_DIR), 0o555);
  return edited;
}

/** A model that never finishes: it asks for a tool that does not exist until its turn budget runs out. */
function neverFinishes(): Provider {
  let turns = 0;
  return {
    name: 'scripted',
    async chat() {
      turns++;
      return {
        text: 'working',
        toolCalls: [{ id: `call-${turns}`, name: 'bogus_tool', args: {} }],
        usage: { inputTokens: 100, outputTokens: 10 },
      };
    },
  };
}

/** A model that changes nothing and finishes at once. */
function finishesAtOnce(): Provider {
  return {
    name: 'scripted',
    async chat() {
      return {
        text: null,
        toolCalls: [{ id: 'finish-1', name: 'finish', args: { outcome: 'done', summary: 'nothing to change' } }],
        usage: { inputTokens: 100, outputTokens: 10 },
      };
    },
  };
}

describe('a rollback whose git clean fails (AC-3.6, AC-3.8)', () => {
  it.skipIf(!enforcesDirModes)('still gives back the uncommitted work, and still reports the failure', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    // git cannot overwrite the file in the read-only directory when it replays the
    // untracked snapshot, and says so: that warning is not what this test is about
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const edited = await seedUserWork(repo);
      const snap = await snapshot(repo);
      // what the failed run did to the tree
      await writeFile(path.join(repo, SCH), edited.replace('KEY_EDITED', 'KEY_RUINED_BY_THE_AGENT'), 'utf8');
      await writeFile(path.join(repo, 'agent-scratch.txt'), 'created by the failed run\n', 'utf8');

      // the failure is not swallowed: the caller still learns the rollback did not finish cleanly...
      await expect(restore(repo, snap)).rejects.toThrow(/git clean/);

      // ...but it did not stop the rollback short of the user's work
      expect(await readFile(path.join(repo, SCH), 'utf8')).toBe(edited);
      expect(await readFile(path.join(repo, 'hand-written-notes.md'), 'utf8')).toBe('do not lose me\n');
      expect(existsSync(path.join(repo, 'agent-scratch.txt'))).toBe(false);
    } finally {
      warn.mockRestore();
      await chmod(path.join(repo, READ_ONLY_DIR), 0o755).catch(() => {});
      await cleanup();
    }
  });

  it.skipIf(!enforcesDirModes)('a failed run reports the failed rollback and leaves the uncommitted work on the tree', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const edited = await seedUserWork(repo);
      const lines: string[] = [];

      const res = await runAgentLoop({
        repoRoot: repo, request: 'draft a note', model: 'gpt-5', provider: neverFinishes(), maxTurns: 2, allowDirty: true,
        log: (l) => lines.push(l),
      });

      expect(res.outcome).toBe('failure');
      expect(lines.some((l) => /rollback failed/i.test(l))).toBe(true);
      expect(await readFile(path.join(repo, SCH), 'utf8')).toBe(edited);
      expect(await readFile(path.join(repo, 'hand-written-notes.md'), 'utf8')).toBe('do not lose me\n');
    } finally {
      warn.mockRestore();
      await chmod(path.join(repo, READ_ONLY_DIR), 0o755).catch(() => {});
      await cleanup();
    }
  });

  it.skipIf(!enforcesDirModes)('a dry run gets the uncommitted work back before the failure escapes', async () => {
    // The dry-run path calls restore() without the guard the failed-run path has,
    // so the failure still escapes runAgentLoop here; guarding it is a separate
    // matter. What this pins is that the user's edit is back by then.
    const { repo, cleanup } = await tempFixtureRepo();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const edited = await seedUserWork(repo);

      await expect(
        runAgentLoop({
          repoRoot: repo, request: 'draft a note', model: 'gpt-5', provider: finishesAtOnce(), maxTurns: 2, allowDirty: true,
          dryRun: true, log: () => {},
        }),
      ).rejects.toThrow(/git clean/);

      expect(await readFile(path.join(repo, SCH), 'utf8')).toBe(edited);
      expect(await readFile(path.join(repo, 'hand-written-notes.md'), 'utf8')).toBe('do not lose me\n');
    } finally {
      warn.mockRestore();
      await chmod(path.join(repo, READ_ONLY_DIR), 0o755).catch(() => {});
      await cleanup();
    }
  });
});
