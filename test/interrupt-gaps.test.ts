import { PassThrough } from 'node:stream';
import { describe, it, expect, vi } from 'vitest';
import { ClaudeCodeProvider, type QueryLike } from '../src/agent/providers/claude-code.js';
import { CursorProvider } from '../src/agent/providers/cursor.js';
import { plainRenderer } from '../src/agent/render.js';
import { runRepl } from '../src/commands/repl.js';
import { confirmTty } from '../src/util/confirm.js';
import { interruptScope } from '../src/util/interrupt.js';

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
