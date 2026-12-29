import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it, expect, vi } from 'vitest';
import { ClaudeCodeProvider, type QueryLike } from '../src/agent/providers/claude-code.js';
import { CursorProvider } from '../src/agent/providers/cursor.js';
import { InteractiveRenderer, plainRenderer } from '../src/agent/render.js';
import { runRepl } from '../src/commands/repl.js';
import { confirmTty } from '../src/util/confirm.js';
import { interruptScope } from '../src/util/interrupt.js';
import { KeyReader } from '../src/util/live-prompt.js';

const messages = [{ role: 'user' as const, content: 'hi' }];

describe('a seeded non-TTY shell run', () => {
  it('takes the interrupt itself and reports the signal exit code', async () => {
    let signalled = false;
    const res = await runRepl({
      repoRoot: '/tmp/repo',
      model: 'gpt-5',
      modelSource: 'flag',
      version: '0.14.0',
      kicadCliVersion: '10.0.8',
      renderer: plainRenderer(() => {}),
      log: () => {},
      input: new PassThrough(),
      output: new PassThrough(),
      seed: 'add a note',
      runRequest: (_req, _log, _renderer, signal) =>
        new Promise((resolve) => {
          if (!signal) return resolve({ outcome: 'failure' });
          signal.addEventListener('abort', () => {
            signalled = true;
            resolve({ outcome: 'failure' });
          });
          setTimeout(() => process.emit('SIGTERM'), 10);
        }),
    });
    expect(signalled).toBe(true);
    expect(res.exitCode).toBe(143);
  });
});

describe('a provider turn cancelled while it is still starting', () => {
  it('claude-code never launches the query once closed during the SDK import', async () => {
    const query = vi.fn();
    let loaded!: (mod: unknown) => void;
    const provider = new ClaudeCodeProvider(undefined, undefined, () => new Promise((r) => (loaded = r)));
    const turn = provider.chat(messages, []);
    await provider.close();
    loaded({ query: query as unknown as QueryLike });
    await expect(turn).rejects.toThrow(/cancelled before launch/);
    expect(query).not.toHaveBeenCalled();
  });

  it('claude-code never launches the query once the signal has aborted', async () => {
    const query = vi.fn();
    const stop = new AbortController();
    stop.abort();
    const provider = new ClaudeCodeProvider(undefined, query as unknown as QueryLike);
    await expect(provider.chat(messages, [], { signal: stop.signal })).rejects.toThrow(/cancelled before launch/);
    expect(query).not.toHaveBeenCalled();
    await provider.close();
  });

  it('cursor never launches the CLI once closed while preparing its workspace', async () => {
    const run = vi.fn();
    const provider = new CursorProvider(undefined, run);
    // Listening before close(): the turn can reject while close() is still pending.
    const cancelled = expect(provider.chat(messages, [])).rejects.toThrow(/cancelled before launch/);
    await provider.close();
    await cancelled;
    expect(run).not.toHaveBeenCalled();
  });
});

describe('a question open when the run is interrupted', () => {
  it('closes its readline and reads as "no"', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const stop = new AbortController();
    const before = input.listenerCount('data') + input.listenerCount('keypress');
    const answer = confirmTty('continue?', stop.signal, input, output);
    setTimeout(() => stop.abort(), 10);
    expect(await answer).toBe(false);
    expect(input.isPaused()).toBe(true);
    expect(input.listenerCount('keypress')).toBeLessThanOrEqual(before);
  });

  it('hands a Ctrl+C readline swallowed to the open interrupt scope', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    Object.assign(input, { isTTY: true });
    Object.assign(output, { isTTY: true });
    output.resume();
    const scope = interruptScope({ notify: () => {} });
    try {
      const answer = confirmTty('continue?', scope.signal, input, output);
      setTimeout(() => input.write('\x03'), 10);
      expect(await answer).toBe(false);
      expect(scope.received()).toBe('SIGINT');
    } finally {
      scope.dispose();
    }
  });

  it('still returns a typed yes', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const answer = confirmTty('continue?', new AbortController().signal, input, output);
    setTimeout(() => input.write('y\n'), 10);
    expect(await answer).toBe(true);
  });
});

describe('a seeded shell run interrupted on a terminal', () => {
  it.each([true, false])('clears the status line before the notice and keeps it in the session log (stdin TTY: %s)', async (stdinTty) => {
    const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-seeded-'));
    const input = new PassThrough();
    const output = new PassThrough();
    Object.assign(input, { isTTY: stdinTty });
    Object.assign(output, { isTTY: true });
    output.resume();
    const screen: string[] = [];
    const renderer = new InteractiveRenderer({ isTTY: true, columns: 80, write: (s: string) => (screen.push(s), true) });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation((l) => void screen.push(`${l}\n`));
    try {
      const done = runRepl({
        repoRoot: repo,
        model: 'gpt-5',
        modelSource: 'flag',
        version: '0.14.0',
        kicadCliVersion: '10.0.8',
        renderer,
        input,
        output,
        seed: 'add a note',
        runRequest: (_req, _log, _renderer, signal) =>
          new Promise((resolve) => {
            renderer.turnStart(1, 40, 0, 0);
            signal!.addEventListener('abort', () => resolve({ outcome: 'failure' }));
            setTimeout(() => process.emit('SIGTERM'), 10);
          }),
      });
      await done;
      const at = screen.findIndex((s) => s.includes('interrupting:'));
      expect(screen[at - 1]).toBe('\r\x1b[2K');
      expect(screen.filter((s) => s.includes('interrupting:'))).toHaveLength(1);
      const runs = path.join(repo, '.copperhead', 'runs');
      const name = (await readdir(runs)).find((f) => f.startsWith('repl-'))!;
      await vi.waitFor(async () => expect(await readFile(path.join(runs, name), 'utf8')).toContain('interrupting:'));
    } finally {
      renderer.finish('');
      consoleLog.mockRestore();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('a shell run that throws after a Ctrl+C', () => {
  const shell = (tty: boolean, lines: string[]) => {
    const input = new PassThrough();
    const output = new PassThrough();
    if (tty) {
      Object.assign(input, { isTTY: true });
      Object.assign(output, { isTTY: true });
    }
    output.resume();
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
      ...(tty ? {} : { seed: 'add a note' }),
      runRequest: () =>
        new Promise((_resolve, reject) => {
          process.emit('SIGINT');
          reject(new Error('rollback broke'));
        }),
    });
    return { input, done };
  };

  it('reports the error and the signal exit code from a seeded non-TTY run', async () => {
    const lines: string[] = [];
    const res = await shell(false, lines).done;
    expect(res).toMatchObject({ ok: false, exitCode: 130 });
    expect(lines.join('\n')).toContain('rollback broke');
  });

  it('keeps the session open on a terminal', async () => {
    const lines: string[] = [];
    const { input, done } = shell(true, lines);
    await new Promise((r) => setTimeout(r, 50));
    input.write('do the thing\r');
    await vi.waitFor(() => expect(lines.join('\n')).toContain('(session continues)'), { timeout: 5000 });
    expect(lines.join('\n')).toContain('rollback broke');
    await new Promise((r) => setTimeout(r, 50));
    input.write('/quit\r');
    await done;
  }, 15_000);
});

describe('ctrl+c typed while the shell reads no keys', () => {
  it('is forwarded as one SIGINT', () => {
    const input = new PassThrough();
    const keys = new KeyReader(input as unknown as NodeJS.ReadStream);
    const emit = vi.spyOn(process, 'emit').mockImplementation(() => true);
    try {
      keys.pause();
      input.emit('data', 'abc\x03');
      expect(emit.mock.calls).toEqual([['SIGINT', 'SIGINT']]);
    } finally {
      emit.mockRestore();
      keys.close();
    }
  });
});

describe('a question that fails for a reason other than the interrupt', () => {
  it('is rethrown', async () => {
    const output = new PassThrough();
    output.write = () => {
      throw new Error('terminal gone');
    };
    await expect(confirmTty('continue?', new AbortController().signal, new PassThrough(), output)).rejects.toThrow('terminal gone');
  });
});
