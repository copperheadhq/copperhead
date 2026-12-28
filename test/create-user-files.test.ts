import { describe, it, expect } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { runAgentLoop, type RunOptions } from '../src/agent/loop.js';
import type { Provider, Turn } from '../src/agent/types.js';
import { changedFiles, commitAll, pathFingerprints } from '../src/util/git.js';
import { tempFixtureRepo } from './helpers.js';

/** Replays a fixed script of turns, running `before` first on each call; the last turn repeats. */
class ScriptedProvider implements Provider {
  readonly name = 'scripted';
  private i = 0;
  constructor(
    private readonly turns: Turn[],
    private readonly before: () => Promise<void> = async () => {},
  ) {}
  async chat(): Promise<Turn> {
    await this.before();
    const t = this.turns[Math.min(this.i, this.turns.length - 1)]!;
    this.i++;
    return t;
  }
}

const done: Turn = {
  text: null,
  toolCalls: [{ id: 'fin', name: 'finish', args: { outcome: 'done', summary: 'nothing to change' } }],
  usage: { inputTokens: 100, outputTokens: 10 },
};

function loopOpts(repo: string, provider: Provider, extra: Partial<RunOptions> = {}): RunOptions {
  return {
    repoRoot: repo,
    request: 'user files test run',
    model: 'gpt-5',
    provider,
    log: () => {},
    allowDirty: true,
    meta: { command: 'create', modelSource: 'flag', version: '9.9.9', kicadCliVersion: '9.0.0' },
    ...extra,
  };
}

const committed = async (repo: string): Promise<string[]> =>
  (await execa('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: repo })).stdout.split('\n').filter(Boolean);
const porcelain = async (repo: string): Promise<string> => (await execa('git', ['status', '--porcelain'], { cwd: repo })).stdout;

describe('commitAll keeps named paths out of the commit (create stage commits)', () => {
  it('leaves an untracked file and an uncommitted edit of the user in the working tree', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await commitAll(repo, 'settle .gitignore'); // commitAll adds its ignore lines on the first call
      await writeFile(path.join(repo, 'mine.txt'), 'untracked notes\n', 'utf8');
      await writeFile(path.join(repo, 'ours.txt'), 'copperhead output\n', 'utf8');
      const readme = (await execa('git', ['ls-files'], { cwd: repo })).stdout.split('\n').filter(Boolean)[0]!;
      await writeFile(path.join(repo, readme), (await readFile(path.join(repo, readme), 'utf8')) + '\nmy edit\n', 'utf8');
      await commitAll(repo, 'stage', { keepOut: ['mine.txt', readme] });
      expect(await committed(repo)).toEqual(['ours.txt']);
      const status = await porcelain(repo);
      expect(status).toContain('?? mine.txt');
      expect(status).toMatch(new RegExp(` M ${readme.replace('.', '\\.')}`));
      expect(await readFile(path.join(repo, 'mine.txt'), 'utf8')).toBe('untracked notes\n');
    } finally {
      await cleanup();
    }
  });

  it('with nothing left to commit after the keep-out, makes no empty commit and returns HEAD', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await commitAll(repo, 'settle .gitignore');
      const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout;
      await writeFile(path.join(repo, 'mine.txt'), 'x\n', 'utf8');
      expect(await commitAll(repo, 'stage', { keepOut: ['mine.txt'] })).toBe(head);
    } finally {
      await cleanup();
    }
  });
});

describe('pathFingerprints', () => {
  it('changes with the content, and is empty for a missing path', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, 'a.txt'), 'one\n', 'utf8');
      const before = await pathFingerprints(repo, ['a.txt', 'gone.txt']);
      expect(before.get('gone.txt')).toBe('');
      expect(before.get('a.txt')).toMatch(/^[0-9a-f]{40}$/);
      await writeFile(path.join(repo, 'a.txt'), 'two\n', 'utf8');
      expect((await pathFingerprints(repo, ['a.txt'])).get('a.txt')).not.toBe(before.get('a.txt'));
    } finally {
      await cleanup();
    }
  });
});

describe('a run with commitKeepOut never commits the user\'s own dirty files', () => {
  it('commits the run and leaves the untracked file of the user untracked', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, 'my-notes.txt'), 'do not touch\n', 'utf8');
      const res = await runAgentLoop(loopOpts(repo, new ScriptedProvider([done]), { commitKeepOut: ['my-notes.txt'] }));
      expect(res.outcome).toBe('success');
      expect(res.commit).toBeTruthy();
      expect(await committed(repo)).not.toContain('my-notes.txt');
      expect(await porcelain(repo)).toContain('?? my-notes.txt');
    } finally {
      await cleanup();
    }
  });

  it('control: without commitKeepOut the same run sweeps the file into its commit (the old behavior)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, 'my-notes.txt'), 'do not touch\n', 'utf8');
      const res = await runAgentLoop(loopOpts(repo, new ScriptedProvider([done])));
      expect(res.outcome).toBe('success');
      expect(await committed(repo)).toContain('my-notes.txt');
    } finally {
      await cleanup();
    }
  });

  it('refuses to commit when the run itself changed one of those files, and names it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const notes = path.join(repo, 'my-notes.txt');
      await writeFile(notes, 'mine\n', 'utf8');
      const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout;
      const lines: string[] = [];
      const provider = new ScriptedProvider([done], async () => {
        await writeFile(notes, 'mine, and then the run wrote here\n', 'utf8');
      });
      const res = await runAgentLoop(loopOpts(repo, provider, { commitKeepOut: ['my-notes.txt'], log: (l) => lines.push(l) }));
      expect(res.outcome).not.toBe('success');
      expect(res.exitPath).toBe('commit-failed');
      expect(res.summary + lines.join('\n')).toContain('my-notes.txt');
      expect((await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout).toBe(head);
    } finally {
      await cleanup();
    }
  });
});

describe('names git would quote, and renames (review of the first version)', () => {
  it('changedFiles returns a non-ASCII name literally, and both sides of a rename', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, 'caf\u00e9.txt'), 'x\n', 'utf8');
      const tracked = (await execa('git', ['ls-files'], { cwd: repo })).stdout.split('\n').filter(Boolean)[0]!;
      await execa('git', ['mv', tracked, 'moved-away.txt'], { cwd: repo });
      const files = await changedFiles(repo, 'HEAD');
      expect(files).toContain('caf\u00e9.txt');
      expect(files).toContain(tracked);
      expect(files).toContain('moved-away.txt');
    } finally {
      await cleanup();
    }
  });

  it('keeps a non-ASCII untracked file and a renamed file (both names) out of the commit', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await commitAll(repo, 'settle .gitignore');
      const tracked = (await execa('git', ['ls-files'], { cwd: repo })).stdout.split('\n').filter(Boolean).find((f) => f !== '.gitignore')!;
      await writeFile(path.join(repo, 'caf\u00e9.txt'), 'private\n', 'utf8');
      await execa('git', ['mv', tracked, 'moved-away.txt'], { cwd: repo });
      await writeFile(path.join(repo, 'ours.txt'), 'copperhead output\n', 'utf8');
      const keep = (await changedFiles(repo, 'HEAD')).filter((f) => f !== 'ours.txt');
      await commitAll(repo, 'stage', { keepOut: keep });
      expect(await committed(repo)).toEqual(['ours.txt']);
      expect(await readFile(path.join(repo, 'caf\u00e9.txt'), 'utf8')).toBe('private\n');
      expect(await readFile(path.join(repo, 'moved-away.txt'), 'utf8')).toBeTruthy();
    } finally {
      await cleanup();
    }
  });

  it('a refused run leaves no stash entry for a retry to put back', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const notes = path.join(repo, 'my-notes.txt');
      await writeFile(notes, 'mine\n', 'utf8');
      const provider = new ScriptedProvider([done], async () => {
        await writeFile(notes, 'mine, and then the run wrote here\n', 'utf8');
      });
      const res = await runAgentLoop(loopOpts(repo, provider, { commitKeepOut: ['my-notes.txt'] }));
      expect(res.exitPath).toBe('commit-failed');
      expect((await execa('git', ['stash', 'list'], { cwd: repo })).stdout).toBe('');
      expect(await readFile(notes, 'utf8')).toBe('mine\n'); // rolled back to what the user had
    } finally {
      await cleanup();
    }
  });
});
