import { PassThrough } from 'node:stream';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { banner, idleHint, runRepl, type ReplOptions } from '../src/commands/repl.js';
import { runInit } from '../src/memory/scaffold.js';
import { plainRenderer } from '../src/agent/render.js';
import { setColorEnabled } from '../src/agent/theme.js';
import { tempFixtureRepo } from './helpers.js';

const base = { modelSource: 'flag' as const, version: '0.14.0', kicadCliVersion: '10.0.8' };

beforeEach(() => {
  setColorEnabled(false);
  process.env.COPPERHEAD_NO_ANIM = '1';
});

/** Run the shell, type each line, quit; returns everything logged. */
async function session(repoRoot: string, typed: string[], extra: Partial<ReplOptions> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(input, { isTTY: true });
  Object.assign(output, { isTTY: true });
  output.resume();
  const lines: string[] = [];
  const opts: ReplOptions = {
    ...base,
    repoRoot,
    model: 'claude-code',
    renderer: plainRenderer(() => {}),
    log: (l) => lines.push(l),
    input,
    output,
    runRequest: vi.fn(async () => ({ outcome: 'success' as const })),
    ...extra,
  };
  const done = runRepl(opts);
  const waitFor = async (n: number): Promise<void> => {
    await vi.waitFor(() => expect(lines.filter((l) => l.startsWith('  → ')).length).toBeGreaterThanOrEqual(n));
    await new Promise((r) => setTimeout(r, 50));
  };
  await new Promise((r) => setTimeout(r, 50));
  for (const [i, line] of typed.entries()) {
    input.write(`${line}\r`);
    await waitFor(i + 1);
  }
  return { lines, opts, input, done };
}

async function quit(s: { input: PassThrough; done: Promise<unknown>; lines: string[] }, after: string): Promise<string> {
  await vi.waitFor(() => expect(s.lines.join('\n')).toContain(after), { timeout: 30_000 });
  await new Promise((r) => setTimeout(r, 50));
  s.input.write('/quit\r');
  await s.done;
  return s.lines.join('\n');
}

describe('/check summary', () => {
  it('does not say "all green" under an error-severity legibility finding', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const text = await quit(await session(repo, ['/check']), 'check: ');
      expect(text).toMatch(/legibility: 1 error/);
      expect(text).not.toContain('check: all green');
      expect(text).toContain('check: gates passed, but 1 error-severity legibility finding');
    } finally {
      await cleanup();
    }
  });
});

describe('/model with an argument', () => {
  it('switches to the named model without opening the picker', async () => {
    const s = await session('/tmp/repo', ['/model gpt-5']);
    const text = await quit(s, 'gpt-5');
    expect(s.opts.model).toBe('gpt-5');
    expect(text).toContain('model switched to gpt-5');
  });

  it('refuses an unknown name and keeps the current model', async () => {
    const s = await session('/tmp/repo', ['/model bogus']);
    const text = await quit(s, 'bogus');
    expect(s.opts.model).toBe('claude-code');
    expect(text).toContain('unknown model "bogus"');
  });
});

describe('/model argument edges', () => {
  it('accepts a prefixed id and refuses a prefix with no model after it', async () => {
    const s = await session('/tmp/repo', ['/model compat:vendor/model-1', '/model codex:']);
    const text = await quit(s, 'unknown model "codex:"');
    expect(s.opts.model).toBe('compat:vendor/model-1');
    expect(text).toContain('model switched to compat:vendor/model-1');
  });
});

describe('/model with OpenAI ids outside gpt-*', () => {
  it.each(['ft:gpt-4o-mini:acme::abc123', 'chatgpt-4o-latest', 'o3-mini'])('switches to %s', async (id) => {
    const s = await session('/tmp/repo', [`/model ${id}`]);
    await quit(s, id);
    expect(s.opts.model).toBe(id);
  });
});

describe('idle footer hint', () => {
  it('keeps the quit hint whole as the terminal narrows', () => {
    expect(idleHint(100)).toBe('/ for commands · pgup history · ctrl+c twice to quit');
    expect(idleHint(40)).toBe('/ for commands · ctrl+c twice to quit');
    expect(idleHint(24)).toBe('ctrl+c twice to quit');
  });
});

describe('banner in a narrow terminal', () => {
  it('keeps every row inside the width, with the version and the end of the path', () => {
    const rows = banner({ ...base, repoRoot: '/very/long/path/to/some/hardware/project/usb-c-breakout', model: 'claude-code', renderer: plainRenderer(() => {}) }, 40);
    for (const row of rows) expect(row.length, row).toBeLessThan(40);
    expect(rows.join('\n')).toContain('v0.14.0');
    expect(rows.join('\n')).toContain('usb-c-breakout');
  });
});

describe('a terminal that reports 0 columns', () => {
  it('is treated as width unknown, not as a one-column terminal', () => {
    const opts = { ...base, repoRoot: '/tmp/repo', model: 'claude-code', renderer: plainRenderer(() => {}) };
    expect(banner(opts, 0)).toEqual(banner(opts));
    expect(idleHint(0)).toBe(idleHint());
  });
});

describe('/model with a near miss of a claude name', () => {
  it.each(['claude-codex', 'claude-cod', 'gpt-x'])('refuses %s instead of sending it to the paid API', async (id) => {
    const s = await session('/tmp/repo', [`/model ${id}`]);
    const text = await quit(s, id);
    expect(s.opts.model).toBe('claude-code');
    expect(text).toContain(`unknown model "${id}"`);
  });
});
