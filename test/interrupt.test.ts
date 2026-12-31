import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { describe, it, expect, vi } from 'vitest';
import { runAgentLoop, type RunOptions } from '../src/agent/loop.js';
import { InteractiveRenderer, plainRenderer } from '../src/agent/render.js';
import { commitAllThroughInterrupt } from '../src/util/git.js';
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

  it('ends a run that is waiting on the turn-budget question', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      const onBudgetExhausted = (): Promise<number> => {
        setTimeout(() => stop.abort(), 20);
        return new Promise(() => {});
      };
      const res = await run(repo, script(unlock, write), stop.signal, { maxTurns: 2, onBudgetExhausted });
      expect(res.exitPath).toBe('interrupted');
      expect(await status(repo)).toBe('');
      expect(await stashes(repo)).toContain('copperhead failed run');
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

describe('a commit the signal killed after it had landed', () => {
  it('is not made a second time', async () => {
    await repoWith(async (repo) => {
      const before = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout;
      const hook = path.join(repo, '.git', 'hooks', 'post-commit');
      await writeFile(hook, '#!/bin/sh\nkill -INT $PPID\nsleep 1\n');
      await chmod(hook, 0o755);
      await writeFile(path.join(repo, 'note.md'), 'x\n');
      const head = await commitAllThroughInterrupt(repo, 'note', before);
      expect((await execa('git', ['log', '--format=%H', `${before}..HEAD`], { cwd: repo })).stdout).toBe(head);
    });
  }, 30_000);

  // root writes a 0o444 .gitignore anyway, so the tree would end up clean
  it.skipIf(process.getuid?.() === 0)('is kept when the tree still holds a file the commit left out', async () => {
    await repoWith(async (repo) => {
      const before = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout;
      // A .env that commitAll leaves out and cannot add to .gitignore keeps the tree dirty.
      await chmod(path.join(repo, '.gitignore'), 0o444);
      await writeFile(path.join(repo, '.env'), 'KEY=1\n');
      const hook = path.join(repo, '.git', 'hooks', 'post-commit');
      await writeFile(hook, '#!/bin/sh\nkill -INT $PPID\nsleep 1\n');
      await chmod(hook, 0o755);
      await writeFile(path.join(repo, 'note.md'), 'x\n');
      const head = await commitAllThroughInterrupt(repo, 'note', before);
      expect((await execa('git', ['log', '--format=%H', `${before}..HEAD`], { cwd: repo })).stdout).toBe(head);
      expect(await status(repo)).toContain('.env');
    });
  }, 30_000);
});

describe('the status-line renderer during a run that can roll back', () => {
  it('leaves SIGINT to the interrupt scope', () => {
    const listeners = (['SIGINT', 'exit'] as const).map((ev) => [ev, process.listeners(ev)] as const);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const scope = interruptScope({ notify: () => {} });
    try {
      new InteractiveRenderer({ isTTY: true, columns: 80, write: () => true });
      process.emit('SIGINT');
      expect(scope.signal.aborted).toBe(true);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      scope.dispose();
      exit.mockRestore();
      for (const [ev, kept] of listeners) {
        for (const added of process.listeners(ev)) if (!kept.includes(added as never)) process.removeListener(ev, added as () => void);
      }
    }
  });
});

describe('ctrl+c reaching the openspec archive', () => {
  /** A repo with openspec set up and a stand-in `openspec` on PATH, whose `archive` runs `onArchive` first. */
  async function withOpenspec(onArchive: string, fn: (repo: string) => Promise<void>): Promise<void> {
    const bin = await mkdtemp(path.join(tmpdir(), 'copperhead-openspec-'));
    const fake = path.join(bin, 'openspec');
    await writeFile(
      fake,
      `#!/bin/sh\n[ "$1" = archive ] || exit 0\n${onArchive}\nmkdir -p openspec/changes/archive\nmv "openspec/changes/$2" "openspec/changes/archive/$2"\n`,
    );
    await chmod(fake, 0o755);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      await repoWith(async (repo) => {
        await mkdir(path.join(repo, 'openspec'), { recursive: true });
        await writeFile(path.join(repo, 'openspec', 'config.yaml'), 'schema: spec-driven\n');
        await execa('git', ['add', '-A'], { cwd: repo });
        await execa('git', ['commit', '-qm', 'openspec'], { cwd: repo });
        await fn(repo);
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(bin, { recursive: true, force: true });
    }
  }
  const finish = turn(['finish', { outcome: 'done', summary: 'nothing to change' }]);

  async function expectArchived(repo: string): Promise<void> {
    const res = await run(repo, script(unlock, finish), new AbortController().signal);
    expect(res.exitPath).toBe('done');
    expect(existsSync(path.join(repo, 'openspec', 'changes', 'archive', 'c1'))).toBe(true);
    expect(await status(repo)).toBe('');
    expect((await execa('git', ['log', '-1', '--format=%s'], { cwd: repo })).stdout).toBe('copperhead: archive change c1');
  }

  it('makes the archive commit again when the signal killed it', async () => {
    await withOpenspec('', async (repo) => {
      // Lets the run commit through and interrupts the next one, which is the archive's.
      const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
      await writeFile(
        hook,
        '#!/bin/sh\necho x >> .git/commits\n[ "$(wc -l < .git/commits)" -eq 2 ] || exit 0\nkill -INT $PPID\nsleep 1\n',
      );
      await chmod(hook, 0o755);
      await expectArchived(repo);
    });
  }, 60_000);

  it('runs the archive again when the signal killed it', async () => {
    await withOpenspec('[ -f .git/hit ] || { touch .git/hit; kill -INT $$; }', expectArchived);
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

describe('SIGTERM in the shell during a run', () => {
  it('ends the session after the run, with the signal exit code', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    Object.assign(input, { isTTY: true });
    Object.assign(output, { isTTY: true });
    output.resume();
    const done = runRepl({
      repoRoot: '/tmp/repo',
      model: 'gpt-5',
      modelSource: 'flag',
      version: '0.14.0',
      kicadCliVersion: '10.0.8',
      renderer: plainRenderer(() => {}),
      log: () => {},
      input,
      output,
      runRequest: (_req, _log, _renderer, signal) =>
        new Promise((resolve) => {
          signal!.addEventListener('abort', () => resolve({ outcome: 'failure' }));
          setTimeout(() => process.emit('SIGTERM'), 20);
        }),
    });
    await new Promise((r) => setTimeout(r, 50));
    input.write('do the thing\r');
    expect((await done).exitCode).toBe(143);
  }, 15_000);
});

describe('ctrl+c reaching the rollback of a run that failed on its own', () => {
  /**
   * A `git` on PATH that dies of SIGINT, as a terminal's Ctrl+C would kill it, the first time its arguments
   * match the shell pattern `match`. `first` runs before it dies, for a signal that arrives after the work.
   */
  async function interruptingGit(match: string, fn: () => Promise<void>, first = ''): Promise<void> {
    const bin = await mkdtemp(path.join(tmpdir(), 'copperhead-git-'));
    const real = (await execa('which', ['git'])).stdout;
    const fake = path.join(bin, 'git');
    await writeFile(
      fake,
      `#!/bin/sh\ncase "$*" in ${match}) [ -f "${bin}/hit" ] || { touch "${bin}/hit"; ${first.replaceAll('REAL', real)} kill -INT $$; } ;; esac\nexec "${real}" "$@"\n`,
    );
    await chmod(fake, 0o755);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      await fn();
      expect(existsSync(path.join(bin, 'hit'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(bin, { recursive: true, force: true });
    }
  }
  const broken = (): Promise<Turn> => Promise.reject(new Error('boom'));

  it.each(['stash create', 'reset --hard'])('still preserves the work and restores the tree (git %s killed)', async (match) => {
    await repoWith(async (repo) => {
      await interruptingGit(`"${match}"*`, async () => {
        const res = await run(repo, script(unlock, write, broken), new AbortController().signal);
        expect(res.exitPath).toBe('provider-error');
      });
      expect(await status(repo)).toBe('');
      expect(await stashes(repo)).toContain('copperhead failed run');
    });
  }, 60_000);

  it('still puts back the untracked files an --allow-dirty run started with', async () => {
    await repoWith(async (repo) => {
      const mine = path.join(repo, 'docs', 'MINE.md');
      await writeFile(mine, 'mine\n');
      await interruptingGit('"checkout-index"*', async () => {
        await run(repo, script(unlock, write, broken), new AbortController().signal, { allowDirty: true });
      });
      expect(await readFile(mine, 'utf8')).toBe('mine\n');
    });
  }, 60_000);

  it('stores the work once when the signal kills a stash store that had already landed', async () => {
    await repoWith(async (repo) => {
      // The pause gives a second stash commit a later timestamp, so it could not collapse into the first.
      await interruptingGit(
        '"stash store"*',
        async () => {
          await run(repo, script(unlock, write, broken), new AbortController().signal);
        },
        '"REAL" "$@"; sleep 1.1;',
      );
      expect((await stashes(repo)).split('\n')).toHaveLength(1);
      expect(await status(repo)).toBe('');
    });
  }, 60_000);

  it('still rolls back when the turn budget runs out', async () => {
    await repoWith(async (repo) => {
      await interruptingGit('"diff --name-only"*', async () => {
        const res = await run(repo, script(unlock, write), new AbortController().signal, { maxTurns: 2 });
        expect(res.exitPath).toBe('turn-budget-exhausted');
      });
      expect(await status(repo)).toBe('');
      expect(await stashes(repo)).toContain('copperhead failed run');
    });
  }, 60_000);

  it('still reverts a dry run', async () => {
    await repoWith(async (repo) => {
      const finish = turn(['finish', { outcome: 'done', summary: 'noted' }]);
      await interruptingGit('"diff"', async () => {
        const res = await run(repo, script(unlock, finish), new AbortController().signal, { dryRun: true });
        expect(res.exitPath).toBe('done');
      });
      expect(await status(repo)).toBe('');
    });
  }, 60_000);
});

describe('a gate question that fails without an interrupt', () => {
  it('surfaces the error instead of reading it as "no"', async () => {
    await repoWith(async (repo) => {
      let seen = '';
      const provider = script(unlock, turn(['finish', { outcome: 'done', summary: 'nothing to change' }]));
      const chat = provider.chat;
      provider.chat = async (...args) => {
        seen = JSON.stringify(args[0]);
        return chat(...args);
      };
      await run(repo, provider, new AbortController().signal, {
        interactive: true,
        maxTurns: 3,
        confirm: () => Promise.reject(new Error('terminal gone')),
      });
      expect(seen).toContain('terminal gone');
    });
  }, 60_000);
});

describe('interrupting generate_report', () => {
  const report = turn(['generate_report', {}]);
  const reads = turn(['check_drift', {}]);

  it('makes no further model call and runs no tool once the signal aborts', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      const tools: string[] = [];
      const provider = script(report, async () => {
        stop.abort();
        return reads;
      });
      const res = await run(repo, provider, stop.signal, {
        renderer: { ...plainRenderer(() => {}), toolResult: (name) => void tools.push(name) },
      });
      expect(res.exitPath).toBe('interrupted');
      expect(provider.calls).toBe(2);
      const transcript = await readFile(path.join(res.transcriptDir, 'transcript.jsonl'), 'utf8');
      expect(transcript).not.toContain('"skill-tool"');
    });
  }, 60_000);

  it('cancels a hung report turn and hands the provider the signal', async () => {
    await repoWith(async (repo) => {
      const stop = new AbortController();
      let given: AbortSignal | undefined;
      const provider = script(report, () => {
        setTimeout(() => stop.abort(), 20);
        return hang();
      });
      const chat = provider.chat;
      provider.chat = async (messages, t, o) => {
        given = o?.signal;
        return chat(messages, t, o);
      };
      const res = await run(repo, provider, stop.signal);
      expect(res.exitPath).toBe('interrupted');
      expect(given).toBe(stop.signal);
      expect(provider.closed).toBeGreaterThan(0);
    });
  }, 30_000);
});
