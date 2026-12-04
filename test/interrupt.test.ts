import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { describe, it, expect, vi } from 'vitest';
import { runAgentLoop, type RunOptions } from '../src/agent/loop.js';
import { plainRenderer } from '../src/agent/render.js';
import { runRepl } from '../src/commands/repl.js';
import { runInit } from '../src/memory/scaffold.js';
import { interruptScope, interruptOwned } from '../src/util/interrupt.js';
import type { Provider, Turn } from '../src/agent/types.js';
import { tempFixtureRepo } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1 };
const turn = (...calls: [string, Record<string, unknown>][]): Turn => ({
  text: null,
  toolCalls: calls.map(([name, args], i) => ({ id: `${name}-${i}`, name, args })),
  usage,
});
const unlock = turn(['propose_change', { id: 'c1', why: 'w', what_changes: '- x', tasks: '- [ ] t' }], ['validate_change', {}]);
const write = turn(['write_file', { path: 'docs/UNVERIFIED.md', content: 'half done\n' }]);
const hang = (): Promise<Turn> => new Promise(() => {});

/** Plays `steps` in order; each is a turn or a function that produces one. */
function script(...steps: (Turn | (() => Promise<Turn>))[]): Provider & { calls: number; closed: number } {
  const p = {
    name: 'scripted',
    calls: 0,
    closed: 0,
    chat: async () => {
      const s = steps[Math.min(p.calls++, steps.length - 1)]!;
      return typeof s === 'function' ? s() : s;
    },
    close: async () => {
      p.closed++;
    },
  };
  return p;
}

async function repoWith(fn: (repo: string) => Promise<void>): Promise<void> {
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    await runInit({ repoRoot: repo, installHooks: false });
    await writeFile(path.join(repo, '.gitignore'), '.copperhead/runs/\n.copperhead/llm-cache/\n');
    await execa('git', ['add', '-A'], { cwd: repo });
    await execa('git', ['commit', '-qm', 'base'], { cwd: repo });
    await fn(repo);
  } finally {
    await cleanup();
  }
}

const run = (repo: string, provider: Provider, signal: AbortSignal, extra: Partial<RunOptions> = {}) =>
  runAgentLoop({ repoRoot: repo, request: 'add a note', model: 'gpt-5', provider, signal, log: () => {}, ...extra });

const status = async (repo: string) => (await execa('git', ['status', '--porcelain'], { cwd: repo })).stdout;
const stashes = async (repo: string) => (await execa('git', ['stash', 'list'], { cwd: repo })).stdout;

describe('interrupting a run', () => {
  it('cancels a hung provider turn, restores the tree and keeps the work in a stash', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      const provider = script(unlock, write, () => {
        setTimeout(() => stop.abort(), 20);
        return hang();
      });
      const res = await run(repo, provider, stop.signal);
      expect(res.outcome).toBe('failure');
      expect(res.exitPath).toBe('interrupted');
      expect(await status(repo)).toBe('');
      expect(await stashes(repo)).toContain('copperhead failed run');
      expect(provider.closed).toBeGreaterThan(0);
    });
  }, 60_000);

  it('runs no tool from a reply that arrives with the interrupt', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      const provider = script(unlock, async () => {
        stop.abort();
        return write;
      });
      const res = await run(repo, provider, stop.signal);
      expect(res.exitPath).toBe('interrupted');
      expect(await stashes(repo)).not.toContain('UNVERIFIED');
      expect(existsSync(path.join(repo, 'docs', 'UNVERIFIED.md'))).toBe(false);
    });
  }, 60_000);

  it('does not sit out a rate-limit wait, or call the provider again', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      const provider = script(() => {
        setTimeout(() => stop.abort(), 20);
        return Promise.reject(Object.assign(new Error('slow down'), { status: 429, headers: { 'retry-after': '60' } }));
      });
      const res = await run(repo, provider, stop.signal);
      expect(res.exitPath).toBe('interrupted');
      expect(provider.calls).toBe(1);
    });
  }, 20_000);

  it('ends a run that is waiting on a confirmation', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      let handed: AbortSignal | undefined;
      const confirm = (_question: string, signal?: AbortSignal): Promise<boolean> => {
        handed = signal;
        setTimeout(() => stop.abort(), 20);
        return new Promise(() => {});
      };
      const res = await run(repo, script(unlock, hang), stop.signal, { interactive: true, confirm });
      expect(res.exitPath).toBe('interrupted');
      expect(handed).toBe(stop.signal);
      expect(await status(repo)).toBe('');
    });
  }, 20_000);

  it('keeps the uncommitted work an --allow-dirty run started with', async () => {
    await repoWith(async (repo) => {
      const mine = path.join(repo, 'docs', 'MINE.md');
      await writeFile(mine, 'my own notes\n');
      const stop = new AbortController();
      const provider = script(unlock, write, () => {
        setTimeout(() => stop.abort(), 20);
        return hang();
      });
      await run(repo, provider, stop.signal, { allowDirty: true });
      expect(await readFile(mine, 'utf8')).toBe('my own notes\n');
      expect(existsSync(path.join(repo, 'docs', 'UNVERIFIED.md'))).toBe(false);
    });
  }, 60_000);

  it('completes the commit when it arrives after finish was accepted', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      const base = plainRenderer(() => {});
      const renderer = {
        ...base,
        toolResult: (name: string) => {
          if (name === 'finish') stop.abort();
        },
      };
      const res = await run(repo, script(turn(['finish', { outcome: 'done', summary: 'nothing to change' }])), stop.signal, { renderer });
      expect(res.outcome).toBe('success');
      expect(res.commit).toBeTruthy();
    });
  }, 60_000);
});

describe('ctrl+c reaching the final commit', () => {
  // A terminal sends Ctrl+C to git too. The hook stands in for that: it interrupts the first `git commit`.
  it('commits anyway, since finish was already accepted', async () => {
    await repoWith(async (repo) => {
      const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
      await writeFile(hook, '#!/bin/sh\n[ -f .git/hit ] && exit 0\ntouch .git/hit\nkill -INT $PPID\nsleep 1\n');
      await chmod(hook, 0o755);
      const res = await run(repo, script(turn(['finish', { outcome: 'done', summary: 'nothing to change' }])), new AbortController().signal);
      expect(existsSync(path.join(repo, '.git', 'hit'))).toBe(true);
      expect(res.exitPath).toBe('done');
      expect(res.commit).toBeTruthy();
      expect(await status(repo)).toBe('');
    });
  }, 60_000);
});

describe('interrupt scope', () => {
  it('aborts on the first signal and forces exit on the next', async () => {
    let now = 1000;
    const exit = vi.fn();
    const lines: string[] = [];
    const before = process.listenerCount('SIGINT');
    const scope = interruptScope({ notify: (l) => lines.push(l), exit, now: () => now });
    try {
      expect(interruptOwned()).toBe(true);
      process.emit('SIGINT');
      process.emit('SIGINT'); // the same keypress delivered twice
      expect(scope.signal.aborted).toBe(true);
      expect(scope.received()).toBe('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      expect(lines.join('\n')).toContain('press ctrl+c again');
      now += 500;
      process.emit('SIGINT');
      expect(exit).toHaveBeenCalledWith(130);
    } finally {
      scope.dispose();
    }
    expect(interruptOwned()).toBe(false);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});

describe('ctrl+c in the shell during a run', () => {
  it('aborts the run and keeps the session', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    Object.assign(input, { isTTY: true });
    Object.assign(output, { isTTY: true });
    output.resume();
    const lines: string[] = [];
    let aborted = false;
    const done = runRepl({
      repoRoot: '/tmp/repo',
      model: 'gpt-5',
      modelSource: 'flag',
      version: '0.14.0',
      kicadCliVersion: '10.0.8',
      renderer: plainRenderer(() => {}),
      log: (l) => lines.push(l),
      input,
      output,
      runRequest: (_req, _log, _renderer, signal) =>
        new Promise((resolve) => {
          signal!.addEventListener('abort', () => {
            aborted = true;
            resolve({ outcome: 'failure' });
          });
          setTimeout(() => process.emit('SIGINT'), 20);
        }),
    });
    await new Promise((r) => setTimeout(r, 50));
    input.write('do the thing\r');
    await vi.waitFor(() => expect(lines.join('\n')).toContain('session continues'), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    input.write('/quit\r');
    await done;
    expect(aborted).toBe(true);
  }, 15_000);
});
