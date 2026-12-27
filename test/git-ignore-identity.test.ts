import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { commitAll, commitIdentityProblem, gitPreflight, snapshot } from '../src/util/git.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

// copperhead 0.15.0 test report, bugs 3 and 4: a stage commit swept the run
// logs (and any .env holding API keys) into the user's history, and a machine
// with no git identity did a whole run before failing at the commit.

const ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** No identity anywhere git looks, and no fallback to the host name (what a domain-less Linux host gets). */
function noIdentity(dir: string): void {
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'no-global-config');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'user.useConfigOnly';
  process.env.GIT_CONFIG_VALUE_0 = 'true';
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete process.env[k];
}

describe('stage commits leave the run logs and .env out (bug 3)', () => {
  it('commitAll ignores .copperhead/runs/ and .env, and keeps the user\'s own .gitignore lines', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, '.gitignore'), 'build/\n', 'utf8');
      const run = path.join(repo, '.copperhead', 'runs', '2026-12-14T00-00-00Z');
      await mkdir(run, { recursive: true });
      await writeFile(path.join(run, 'transcript.jsonl'), '{"role":"user"}\n', 'utf8');
      await writeFile(path.join(repo, '.env'), 'ANTHROPIC_API_KEY=not-a-real-key\n', 'utf8');
      await writeFile(path.join(repo, 'notes.md'), 'a design change\n', 'utf8');
      await commitAll(repo, 'create: stage 5');
      const tracked = (await execa('git', ['ls-files'], { cwd: repo })).stdout.split('\n');
      expect(tracked).toContain('notes.md');
      expect(tracked).toContain('.gitignore');
      expect(tracked.filter((f) => f.startsWith('.copperhead/runs/') || f === '.env')).toEqual([]);
      const ignore = await readFile(path.join(repo, '.gitignore'), 'utf8');
      expect(ignore.split('\n')).toEqual(expect.arrayContaining(['build/', '.history/', '.copperhead/runs/', '.env']));
    } finally {
      await cleanup();
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps .env and the run logs out even when .gitignore cannot be written', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const ignore = path.join(repo, '.gitignore');
    try {
      await writeFile(ignore, 'build/\n', 'utf8');
      await execa('git', ['add', '.gitignore'], { cwd: repo });
      await execa('git', ['commit', '-qm', 'ignore'], { cwd: repo });
      await chmod(ignore, 0o444);
      await mkdir(path.join(repo, '.copperhead', 'runs', 'r1'), { recursive: true });
      await writeFile(path.join(repo, '.copperhead', 'runs', 'r1', 'summary.md'), 'run\n', 'utf8');
      await writeFile(path.join(repo, '.env'), 'OPENAI_API_KEY=not-a-real-key\n', 'utf8');
      await writeFile(path.join(repo, 'notes.md'), 'a design change\n', 'utf8');
      await commitAll(repo, 'do: change');
      expect(await readFile(ignore, 'utf8')).toBe('build/\n');
      const tracked = (await execa('git', ['ls-files'], { cwd: repo })).stdout.split('\n');
      expect(tracked).toContain('notes.md');
      expect(tracked.filter((f) => f.startsWith('.copperhead/runs/') || f === '.env')).toEqual([]);
      // and a .env the user tracks on purpose is still committed as they changed it
      await chmod(ignore, 0o644);
      await execa('git', ['add', '-f', '.env'], { cwd: repo });
      await execa('git', ['commit', '-qm', 'track env on purpose'], { cwd: repo });
      await writeFile(path.join(repo, '.env'), 'OPENAI_API_KEY=changed\n', 'utf8');
      await commitAll(repo, 'do: again');
      expect((await execa('git', ['show', 'HEAD:.env'], { cwd: repo })).stdout).toBe('OPENAI_API_KEY=changed');
    } finally {
      await chmod(ignore, 0o644).catch(() => {});
      await cleanup();
    }
  });

  it('init writes the ignore lines, once', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const first = await runInit({ repoRoot: repo, installHooks: false });
      expect(first.created.some((f) => f.startsWith('.gitignore'))).toBe(true);
      const ignore = (await readFile(path.join(repo, '.gitignore'), 'utf8')).split('\n');
      expect(ignore).toEqual(expect.arrayContaining(['.copperhead/runs/', '.env']));
      const again = await runInit({ repoRoot: repo, installHooks: false });
      expect(again.created.some((f) => f.startsWith('.gitignore'))).toBe(false);
    } finally {
      await cleanup();
    }
  });
});

describe('do commits isolate pre-existing user work (#625)', () => {
  it('commits only run paths and preserves the user index, modified files, and untracked files', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const staged = path.join(repo, 'user-wip.txt');
      await writeFile(staged, 'staged user version\n', 'utf8');
      await execa('git', ['add', '--', 'user-wip.txt'], { cwd: repo });
      await writeFile(staged, 'staged user version\nunstaged follow-up\n', 'utf8');
      await writeFile(path.join(repo, 'my-notes.txt'), 'untracked user note\n', 'utf8');

      const snap = await snapshot(repo);
      expect(snap.dirtyPaths).toEqual(expect.arrayContaining(['user-wip.txt', 'my-notes.txt']));

      await writeFile(path.join(repo, 'run-output.md'), 'authored by this run\n', 'utf8');
      const commit = await commitAll(repo, 'copperhead: scoped run', {
        paths: ['run-output.md', '.gitignore'],
        protectPaths: snap.dirtyPaths,
      });

      const committed = (
        await execa('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', commit], { cwd: repo })
      ).stdout.split('\n').filter(Boolean);
      expect(committed.sort()).toEqual(['.gitignore', 'run-output.md']);
      expect(await readFile(path.join(repo, 'my-notes.txt'), 'utf8')).toBe('untracked user note\n');
      expect(await readFile(staged, 'utf8')).toBe('staged user version\nunstaged follow-up\n');
      expect((await execa('git', ['diff', '--cached', '--name-only'], { cwd: repo })).stdout).toContain('user-wip.txt');
      expect((await execa('git', ['diff', '--name-only'], { cwd: repo })).stdout).toContain('user-wip.txt');
      expect((await execa('git', ['ls-files', '--others', '--exclude-standard'], { cwd: repo })).stdout).toContain('my-notes.txt');
    } finally {
      await cleanup();
    }
  });

  it('refuses to commit a run-touched file that was already dirty at startup', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const rel = 'hardware/open-key.kicad_sch';
    try {
      const file = path.join(repo, rel);
      const original = await readFile(file, 'utf8');
      const userEdit = original.replace('KEY_DAH', 'USER_KEY');
      await writeFile(file, userEdit, 'utf8');
      const snap = await snapshot(repo);
      const runEdit = userEdit.replace('USER_KEY', 'RUN_KEY');
      await writeFile(file, runEdit, 'utf8');
      const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout;

      await expect(
        commitAll(repo, 'copperhead: overlapping edit', {
          paths: [rel],
          protectPaths: snap.dirtyPaths,
        }),
      ).rejects.toThrow(/already dirty before this run/);

      expect((await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout).toBe(head);
      expect(await readFile(file, 'utf8')).toBe(runEdit);
    } finally {
      await cleanup();
    }
  });

  it('does not append ignore rules to a pre-existing dirty .gitignore during a scoped commit', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const ignore = path.join(repo, '.gitignore');
      const userText = `${await readFile(ignore, 'utf8')}# user note\n`;
      await writeFile(ignore, userText, 'utf8');
      const snap = await snapshot(repo);

      await writeFile(path.join(repo, 'run-output.md'), 'authored by this run\n', 'utf8');
      const commit = await commitAll(repo, 'copperhead: scoped run', {
        paths: ['run-output.md'],
        protectPaths: snap.dirtyPaths,
      });

      expect((await execa('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', commit], { cwd: repo })).stdout).toBe(
        'run-output.md',
      );
      expect(await readFile(ignore, 'utf8')).toBe(userText);
      expect((await execa('git', ['diff', '--name-only'], { cwd: repo })).stdout).toContain('.gitignore');
    } finally {
      await cleanup();
    }
  });
});

describe('a run refuses up front when git cannot commit (bug 4)', () => {
  it('commitIdentityProblem names git\'s reason; gitPreflight refuses with the fix', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-ident-'));
    try {
      await execa('git', ['init', '-q'], { cwd: dir });
      // a repo-local identity, so the first check does not depend on the host's
      await execa('git', ['config', 'user.name', 'T'], { cwd: dir });
      await execa('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
      await writeFile(path.join(dir, 'a.txt'), 'a', 'utf8');
      await execa('git', ['add', '-A'], { cwd: dir });
      await execa('git', ['commit', '-qm', 'init'], { cwd: dir });
      expect(await commitIdentityProblem(dir)).toBeNull();

      await execa('git', ['config', '--unset', 'user.name'], { cwd: dir });
      await execa('git', ['config', '--unset', 'user.email'], { cwd: dir });
      noIdentity(dir);
      expect(await commitIdentityProblem(dir)).toMatch(/email|ident/i);
      const err = await gitPreflight(dir).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/git cannot make a commit here/);
      expect(err?.message).toMatch(/git config --global user\.email/);

      // and a repo-local identity is enough
      await execa('git', ['config', 'user.name', 'T'], { cwd: dir });
      await execa('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
      expect(await commitIdentityProblem(dir)).toBeNull();
      await expect(gitPreflight(dir)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
