import { describe, it, expect } from 'vitest';
import { execa } from 'execa';
import { existsSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableTools, dispatchTool, dispatchToolResult, registry, runSkillSubRun } from '../src/agent/tools.js';
import { flatten } from '../src/agent/envelope.js';
import { defineSkill, type CatalogTool } from '../src/capabilities/define.js';
import { ToolRegistry } from '../src/agent/registry.js';
import {
  runSkill,
  runSkillCli,
  listSkills,
  catalogNameFromCli,
  providerForSkillRun,
  formatSkillEnvelope,
} from '../src/commands/skill.js';
import { parseToolCalls } from '../src/agent/providers/tool-protocol.js';
import { CodexProvider } from '../src/agent/providers/codex.js';
import { ClaudeCodeProvider } from '../src/agent/providers/claude-code.js';
import { CursorProvider } from '../src/agent/providers/cursor.js';
import { CachingProvider } from '../src/agent/response-cache.js';
import type { Msg, Provider, ToolSchema, Turn } from '../src/agent/types.js';
import { runInit } from '../src/memory/scaffold.js';
import { loadConfig } from '../src/config.js';
import { Transcript } from '../src/agent/transcript.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import type { RunContext } from '../src/agent/context.js';
import { tempFixtureRepo } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

class ScriptedProvider implements Provider {
  readonly name = 'scripted';
  private i = 0;
  calls = 0;
  constructor(private readonly turns: Turn[]) {}
  async chat(): Promise<Turn> {
    this.calls++;
    const t = this.turns[Math.min(this.i, this.turns.length - 1)]!;
    this.i++;
    return t;
  }
}

async function makeCtx(repo: string, unlocked = false): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'reg',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: unlocked,
    changeId: null,
    proposalValidated: unlocked,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    lastLegibility: null,
    lastScore: null,
    lastDrift: null,
    repairCycles: 0,
    finishRequest: null,
  };
}

const reportTurn = (): Turn => ({
  text: null,
  toolCalls: [
    { id: '1', name: 'run_erc', args: {} },
    { id: '2', name: 'run_drc', args: {} },
    { id: '3', name: 'check_drift', args: {} },
    { id: '4', name: 'list_nets', args: {} },
  ],
  usage: { inputTokens: 1, outputTokens: 1 },
});

/** Temporarily stub `run_erc` and `run_drc` so skill tests run deterministically without `kicad-cli`. */
async function withStubbedChecks<T>(
  fn: () => Promise<T>,
  overrides: { erc?: CatalogTool['handler']; drc?: CatalogTool['handler'] } = {},
): Promise<T> {
  const erc = registry.get('run_erc');
  const drc = registry.get('run_drc');
  if (erc?.kind !== 'tool' || drc?.kind !== 'tool') throw new Error('missing check tools');
  const origErc = erc.handler;
  const origDrc = drc.handler;
  try {
    erc.handler =
      overrides.erc ??
      (async (runCtx) => {
        runCtx.lastErc = { ok: true, source: 'erc', violations: [] };
        return { ok: true, summary: 'ERC: clean', viewHint: 'diagnostic' };
      });
    drc.handler =
      overrides.drc ??
      (async (runCtx) => {
        runCtx.lastDrc = { ok: true, source: 'drc', violations: [] };
        return { ok: true, summary: 'DRC: clean', viewHint: 'diagnostic' };
      });
    return await fn();
  } finally {
    erc.handler = origErc;
    drc.handler = origDrc;
  }
}

describe('tool-registry catalog', () => {
  it('exposes a positive protocol version and rejects duplicate names', () => {
    expect(registry.protocolVersion).toBeGreaterThanOrEqual(1);
    const first = registry.all()[0]!;
    expect(() => new ToolRegistry([first, first])).toThrow(/duplicate catalog name/);
  });

  it('combined catalog: read tools and generate_report present, edits absent while locked', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const names = registry.list(ctx).map((e) => e.name);
      expect(names).toContain('read_file');
      expect(names).toContain('generate_report');
      expect(names).not.toContain('edit_file');
      expect(names).not.toContain('write_file');
    } finally {
      await cleanup();
    }
  });

  it('unknown name is unavailable; dispatch of generate_report runs its own checks even after parent checks', async () => {
    await withStubbedChecks(async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      try {
        await runInit({ repoRoot: repo });
        const ctx = await makeCtx(repo);
        const miss = await dispatchToolResult(ctx, 'not_a_tool', {});
        expect(miss.error?.kind).toBe('unavailable');
        const skill = registry.get('generate_report');
        expect(skill?.kind).toBe('skill');
        ctx.lastErc = { ok: true, source: 'erc', violations: [] };
        ctx.lastDrc = { ok: true, source: 'drc', violations: [] };
        ctx.lastDrift = 'drift: clean';
        const provider = new ScriptedProvider([reportTurn()]);
        const env = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, {
          provider,
        });
        expect(env.ok).toBe(true);
        expect(provider.calls).toBe(1);
        expect(env.detail).toContain('run_erc:');
        expect(env.detail).toContain('run_drc:');
        expect(env.detail).toContain('check_drift:');
        expect(env.detail).toContain('list_nets:');
      } finally {
        await cleanup();
      }
    });
  });

  it('generate_report stays incomplete when a required check returns a typed error, even with parent results set', async () => {
    await withStubbedChecks(
      async () => {
        const { repo, cleanup } = await tempFixtureRepo();
        try {
          await runInit({ repoRoot: repo });
          const ctx = await makeCtx(repo);
          ctx.lastErc = { ok: true, source: 'erc', violations: [] };
          ctx.lastDrc = { ok: true, source: 'drc', violations: [] };
          ctx.lastDrift = 'drift: clean';
          const provider = new ScriptedProvider([reportTurn()]);
          const env = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, { provider });
          expect(env.ok).toBe(false);
          expect(env.summary).toBe('design report incomplete');
          expect(provider.calls).toBe(8);
          expect(env.detail).toContain('run_erc:');
          expect(env.detail).toContain('kicad-cli crashed');
        } finally {
          await cleanup();
        }
      },
      {
        erc: async () => {
          throw new Error('kicad-cli crashed');
        },
      },
    );
  });

  it('generate_report completes in one turn when checks return ok: false without a typed error', async () => {
    await withStubbedChecks(
      async () => {
        const { repo, cleanup } = await tempFixtureRepo();
        try {
          await runInit({ repoRoot: repo });
          const ctx = await makeCtx(repo);
          const provider = new ScriptedProvider([reportTurn(), reportTurn()]);
          const env = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, { provider });
          expect(env.ok).toBe(true);
          expect(env.summary).toBe('design report');
          expect(provider.calls).toBe(1);
          expect(env.detail).toContain('ERC: 2 violation(s)');
          expect(env.detail).toContain('DRC: 1 violation(s)');
        } finally {
          await cleanup();
        }
      },
      {
        erc: async (runCtx) => {
          runCtx.lastErc = { ok: false, source: 'erc', violations: [] };
          return { ok: false, summary: 'ERC: 2 violation(s)', detail: 'unconnected pin', viewHint: 'diagnostic' };
        },
        drc: async (runCtx) => {
          runCtx.lastDrc = { ok: false, source: 'drc', violations: [] };
          return { ok: false, summary: 'DRC: 1 violation(s)', detail: 'clearance', viewHint: 'diagnostic' };
        },
      },
    );
  });

  it('a skill whose own isComplete is already satisfied skips provider calls', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const skill = defineSkill({
        schema: { name: 'already_done', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: ['list_nets'],
        maxTurns: 2,
        prompt: () => '',
        isComplete: () => true,
      });
      const provider = new ScriptedProvider([]);
      const env = await runSkillSubRun({ ctx, skill, args: {}, provider });
      expect(env.ok).toBe(true);
      expect(provider.calls).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('a skill without a provider returns a validation envelope', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const env = await dispatchToolResult(ctx, 'generate_report', {});
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('validation');
      expect(flatten(env)).toContain('requires a provider');
    } finally {
      await cleanup();
    }
  });

  it('an off-list skill tool names the real reason, not the proposal lock', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const env = await dispatchToolResult(ctx, 'edit_file', {}, { only: new Set(['read_file']) });
      expect(flatten(env)).toContain('not part of this skill');
      expect(flatten(env)).not.toContain('proposal validates');
    } finally {
      await cleanup();
    }
  });

  it('unlock is presence of edit tools', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      expect(availableTools(ctx).map((t) => t.name)).not.toContain('edit_file');
      ctx.editsUnlocked = true;
      expect(availableTools(ctx).map((t) => t.name)).toContain('edit_file');
    } finally {
      await cleanup();
    }
  });

  it('a skill listing edit_file is absent while locked', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const smuggle = defineSkill({
        schema: { name: 'smuggle_edits', description: 'x', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'mutation',
        tools: ['edit_file', 'read_file'],
        prompt: () => '',
        isComplete: () => true,
      });
      const reg = new ToolRegistry([...registry.all(), smuggle]);
      expect(reg.list(ctx).map((e) => e.name)).not.toContain('smuggle_edits');
    } finally {
      await cleanup();
    }
  });

  it('generate_report cannot write and its report is the envelope', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const skill = registry.get('generate_report');
      expect(skill?.kind).toBe('skill');
      if (skill?.kind !== 'skill') return;
      expect(skill.tools).not.toContain('edit_file');
      expect(skill.tools).not.toContain('write_file');
      expect(skill.tools).not.toContain('propose_change');
      expect(skill.tools).not.toContain('finish');
      const before = await execa('git', ['rev-parse', 'HEAD'], { cwd: repo });
      const result = await runSkill({
        repoRoot: repo,
        name: 'generate-report',
        provider: new ScriptedProvider([reportTurn()]),
      });
      expect(result.summary.length).toBeGreaterThan(0);
      expect(skill.tools.every((n) => !['edit_file', 'write_file'].includes(n))).toBe(true);
      const after = await execa('git', ['rev-parse', 'HEAD'], { cwd: repo });
      expect(after.stdout).toBe(before.stdout);
    } finally {
      await cleanup();
    }
  });

  it('nested skill does not set parent finishRequest', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      ctx.finishRequest = { outcome: 'done', summary: 'parent' };
      await dispatchToolResult(ctx, 'generate_report', {}, { provider: new ScriptedProvider([reportTurn()]) });
      expect(ctx.finishRequest).toEqual({ outcome: 'done', summary: 'parent' });
    } finally {
      await cleanup();
    }
  });

  it('validation results are not retried (empty search is one validation envelope)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const r = await dispatchToolResult(ctx, 'search', { pattern: '' });
      expect(r.error?.kind).toBe('validation');
      expect(flatten(r)).toContain('pattern');
    } finally {
      await cleanup();
    }
  });

  it('a failing diagnostic carries ok false instead of a success glyph', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      await writeFile(path.join(repo, 'docs', 'BOM.md'), '| Refdes | Value | Footprint | MPN | Rationale |\n|---|---|---|---|---|\n| R2 | wrong | x | x | x |\n');
      const ctx = await makeCtx(repo);
      const env = await dispatchToolResult(ctx, 'check_drift', {});
      expect(env.ok).toBe(false);
      expect(flatten(env)).toContain('claims');
    } finally {
      await cleanup();
    }
  });

  it('verify_symbols stays ok when the only findings are uninstalled libraries', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      // One lib_symbols entry from a library that cannot exist on any machine:
      // findings is non-empty but every entry is 'no-library', the unverifiable
      // bucket. verifySchematicSymbols documents that absence of a library is
      // never a mismatch, so the tool must not report failure for "0 issue(s)".
      if (!ctx.config.schematic) throw new Error('expected schematic path');
      await writeFile(
        path.join(repo, ctx.config.schematic),
        '(kicad_sch (version 20231120) (generator "test") (lib_symbols (symbol "NoSuchLib9x:Widget" ' +
          '(pin passive line (at 0 0 0) (length 2.54) (name "A") (number "1")))))\n',
      );
      const env = await dispatchToolResult(ctx, 'verify_symbols', {});
      expect(flatten(env)).toContain('0 issue(s) to reconcile');
      expect(env.ok).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('a thrown 429 retries through withRetry; a plain exception surfaces once (design D10)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const entry = registry.get('list_nets');
      expect(entry?.kind).toBe('tool');
      if (entry?.kind !== 'tool') return;
      const orig = entry.handler;
      try {
        let rateLimited = 0;
        entry.handler = async () => {
          rateLimited++;
          if (rateLimited < 3) throw Object.assign(new Error('rate limited'), { status: 429 });
          return { ok: true, summary: 'nets: 2' };
        };
        const recovered = await dispatchToolResult(ctx, 'list_nets', {});
        expect(recovered.ok).toBe(true);
        expect(rateLimited).toBe(3);

        let plain = 0;
        entry.handler = async () => {
          plain++;
          throw new Error('kicad-cli exploded');
        };
        const failed = await dispatchToolResult(ctx, 'list_nets', {});
        expect(failed.error?.kind).toBe('exception');
        expect(plain).toBe(1);
      } finally {
        entry.handler = orig;
      }
    } finally {
      await cleanup();
    }
  }, 20_000);

  it('a provider throw inside a skill sub-run becomes an exception envelope', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const exploding: Provider = {
        name: 'exploding',
        async chat() {
          throw new Error('provider 502');
        },
      };
      const env = await dispatchToolResult(ctx, 'generate_report', {}, { provider: exploding });
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('exception');
      expect(flatten(env)).toContain('provider 502');
    } finally {
      await cleanup();
    }
  });

  it('a skill provider 429 retries with backoff and then resumes the sub-run', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      let calls = 0;
      const skill = defineSkill({
        schema: { name: 'retry_report', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: [],
        maxTurns: 1,
        prompt: () => '',
        isComplete: () => calls >= 3,
      });
      const provider: Provider = {
        name: 'rate-limited',
        async chat() {
          calls++;
          if (calls < 3) throw Object.assign(new Error('rate limited'), { status: 429 });
          return { text: 'done', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      const env = await runSkillSubRun({ ctx, skill, args: {}, provider });
      expect(env.ok).toBe(true);
      expect(calls).toBe(3);
    } finally {
      await cleanup();
    }
  }, 20_000);

  it('a hung skill provider is bounded by the turn timeout and becomes an envelope', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      ctx.config.turnTimeoutMs = 10;
      let calls = 0;
      let closes = 0;
      const provider: Provider = {
        name: 'hung',
        async chat() {
          calls++;
          return new Promise<Turn>(() => {});
        },
        async close() {
          closes++;
        },
      };
      const env = await dispatchToolResult(ctx, 'generate_report', {}, { provider });
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('exception');
      expect(flatten(env)).toContain('turn exceeded');
      expect(calls).toBe(4);
      expect(closes).toBe(4);
    } finally {
      await cleanup();
    }
  });

  it('a skill turn that keeps streaming outlives turnTimeoutMs', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      ctx.config.turnTimeoutMs = 50;
      let calls = 0;
      let finished = false;
      const skill = defineSkill({
        schema: { name: 'slow_report', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: [],
        maxTurns: 1,
        prompt: () => '',
        isComplete: () => finished,
      });
      const provider: Provider = {
        name: 'slow-streaming',
        chat(_messages, _tools, opts) {
          calls++;
          // Streams every 10ms for 200ms: four times the 50ms inactivity limit.
          return new Promise<Turn>((resolve) => {
            const tick = setInterval(() => opts?.onStream?.(1), 10);
            setTimeout(() => {
              clearInterval(tick);
              finished = true;
              resolve({ text: 'done', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } });
            }, 200);
          });
        },
      };
      const env = await runSkillSubRun({ ctx, skill, args: {}, provider });
      expect(env.ok).toBe(true);
      expect(calls).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('a skill turn still streaming at turnMaxMs fails once, without a retry', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      ctx.config.turnTimeoutMs = 50;
      ctx.config.turnMaxMs = 150;
      let calls = 0;
      const stops: Array<() => void> = [];
      const provider: Provider = {
        name: 'endless-streaming',
        chat(_messages, _tools, opts) {
          calls++;
          return new Promise<Turn>((_, reject) => {
            const tick = setInterval(() => opts?.onStream?.(1), 10);
            stops.push(() => {
              clearInterval(tick);
              reject(new Error('closed'));
            });
          });
        },
        async close() {
          for (const stop of stops.splice(0)) stop();
        },
      };
      const env = await dispatchToolResult(ctx, 'generate_report', {}, { provider });
      expect(env.ok).toBe(false);
      expect(flatten(env)).toContain('hard cap');
      expect(calls).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('an incomplete skill preserves partial results and repeated calls in call order', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const skill = defineSkill({
        schema: { name: 'partial_report', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: ['list_nets'],
        maxTurns: 1,
        prompt: () => '',
        isComplete: () => false,
      });
      const provider = new ScriptedProvider([{
        text: null,
        toolCalls: [
          { id: '1', name: 'list_nets', args: {} },
          { id: '2', name: 'list_nets', args: {} },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      }]);
      const env = await runSkillSubRun({ ctx, skill, args: {}, provider });
      expect(env.ok).toBe(false);
      expect(flatten(env)).toContain('design report incomplete');
      expect((env.detail?.match(/list_nets:/g) ?? []).length).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it('a tool-less skill turn is nudged and the next turn can complete', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const skill = defineSkill({
        schema: { name: 'drift_report', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: ['check_drift'],
        maxTurns: 2,
        prompt: () => '',
        isComplete: (runCtx) => runCtx.lastDrift != null,
      });
      const provider = new ScriptedProvider([
        { text: 'thinking', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
        {
          text: null,
          toolCalls: [{ id: '1', name: 'check_drift', args: {} }],
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]);
      const env = await runSkillSubRun({ ctx, skill, args: {}, provider });
      expect(env.ok).toBe(true);
      expect(provider.calls).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it('a skill turn cut for fabricated results sends the notice after the real results and records the cut (#320)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      let done = false;
      const skill = defineSkill({
        schema: { name: 'cut_report', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: ['list_nets'],
        maxTurns: 4,
        prompt: () => '',
        isComplete: () => done,
      });
      const notice = 'Your last reply went on past its tool call and wrote 1 "[result of …]" block itself.';
      const seen: Msg[][] = [];
      const turns: Turn[] = [
        {
          text: null,
          toolCalls: [{ id: '1', name: 'list_nets', args: {} }],
          usage: { inputTokens: 1, outputTokens: 1 },
          notice,
          discarded: '[result of list_nets]\ninvented',
        },
        // tool-less, cut too: the notice arrives as its nudge
        { text: 'thinking', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, nudge: notice, notice },
        // a provider steer (a malformed call) still reaches the skill's model
        { text: 'thinking', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, nudge: 'Re-emit it as exactly one complete JSON object' },
        { text: 'done', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      ];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          if (seen.length === 4) done = true;
          return turns[seen.length - 1]!;
        },
      };
      await runSkillSubRun({ ctx, skill, args: {}, provider });
      const second = seen[1]!;
      const toolAt = second.findIndex((m) => m.role === 'tool' && m.toolCallId === '1');
      expect(toolAt).toBeGreaterThanOrEqual(0);
      expect(second.findIndex((m) => m.role === 'user' && m.content === notice)).toBeGreaterThan(toolAt);
      expect(seen[2]!.at(-1)).toEqual({ role: 'user', content: notice });
      expect(seen[3]!.at(-1)).toEqual({ role: 'user', content: 'Re-emit it as exactly one complete JSON object' });
      const events = (await readFile(path.join(ctx.transcript.dir, 'transcript.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
      const cuts = events.filter((e) => e.type === 'fabricated-results').map((e) => e.data);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]).toEqual({ skill: 'cut_report', notice, discarded: '[result of list_nets]\ninvented' });
    } finally {
      await cleanup();
    }
  });

  it('a skill turn names the calls that did not run after the real results, without proposal advice (#306)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      let done = false;
      const skill = defineSkill({
        schema: { name: 'net_report', description: 'test', parameters: { type: 'object', properties: {} } },
        version: 1,
        viewHint: 'diagnostic',
        tools: ['list_nets'],
        maxTurns: 3,
        prompt: () => '',
        isComplete: () => done,
      });
      const seen: Msg[][] = [];
      const turns: Turn[] = [
        {
          text: null,
          toolCalls: [{ id: '1', name: 'list_nets', args: {} }],
          usage: { inputTokens: 1, outputTokens: 1 },
          undispatched: { unavailable: ['write_file'], malformed: [] },
        },
        { text: 'done', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      ];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          if (seen.length === 2) done = true;
          return turns[seen.length - 1]!;
        },
      };
      await runSkillSubRun({ ctx, skill, args: {}, provider });
      const second = seen[1]!;
      const toolAt = second.findIndex((m) => m.role === 'tool' && m.toolCallId === '1');
      const noteAt = second.findIndex((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('did not run'));
      expect(toolAt).toBeGreaterThanOrEqual(0);
      expect(noteAt).toBeGreaterThan(toolAt);
      // The skill's catalog has no propose_change, so the note must not send the model there.
      expect(second[noteAt]!.content).toMatch(/"write_file": not a tool in the catalog\. Use one of the available tools: list_nets\./);
      expect(second[noteAt]!.content).not.toMatch(/propose_change/);
      const events = (await readFile(path.join(ctx.transcript.dir, 'transcript.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
      expect(events.find((e) => e.type === 'undispatched-calls')?.data).toEqual({ skill: 'net_report', unavailable: ['write_file'], malformed: [] });
    } finally {
      await cleanup();
    }
  });

  it('off-catalog names stay prose in parseToolCalls', () => {
    const catalog = new Set(['read_file']);
    const parsed = parseToolCalls('```json\n{"tool":"edit_file","args":{}}\n```', () => 'id1', catalog);
    expect(parsed.toolCalls).toEqual([]);
  });

  it('provider-facing flatten is a string', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const s = await dispatchTool(ctx, 'list_nets', {});
      expect(typeof s).toBe('string');
    } finally {
      await cleanup();
    }
  });

  it('runSkillSubRun isolates CodexProvider thread and messageCursor from the outer loop (even via CachingProvider)', async () => {
    await withStubbedChecks(async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'copperhead-skill-codex-cache-'));
      try {
        await runInit({ repoRoot: repo });
        const ctx = await makeCtx(repo);
        const threadPrompts: Array<{ threadIndex: number; workingDirectory: string; prompt: string }> = [];
        const threadDirs: string[] = [];
        let threadCount = 0;

        const codex = new CodexProvider({
          client: {
            startThread(options) {
              const idx = threadCount++;
              const wd = options?.workingDirectory ?? '';
              threadDirs.push(wd);
              return {
                async run(prompt) {
                  threadPrompts.push({ threadIndex: idx, workingDirectory: wd, prompt });
                  if (idx === 0 && threadPrompts.filter((p) => p.threadIndex === 0).length === 1) {
                    return {
                      finalResponse: JSON.stringify({
                        text: '',
                        toolCalls: [{ id: 'outer-1', name: 'generate_report', arguments: '{"scope":"all"}' }],
                      }),
                      usage: { input_tokens: 1, output_tokens: 1 },
                    };
                  }
                  if (idx === 1) {
                    return {
                      finalResponse: JSON.stringify({
                        text: '',
                        toolCalls: [
                          { id: 'inner-1', name: 'run_erc', arguments: '{}' },
                          { id: 'inner-2', name: 'run_drc', arguments: '{}' },
                          { id: 'inner-3', name: 'check_drift', arguments: '{}' },
                        ],
                      }),
                      usage: { input_tokens: 1, output_tokens: 1 },
                    };
                  }
                  return {
                    finalResponse: JSON.stringify({ text: 'outer done', toolCalls: [] }),
                    usage: { input_tokens: 1, output_tokens: 1 },
                  };
                },
              };
            },
          },
        });
        const cached = new CachingProvider(codex, cacheDir);
        const outerTools: ToolSchema[] = availableTools(ctx).map((e) => e.schema);
        const outerMessages: Msg[] = [
          { role: 'system', content: 'OUTER_SYSTEM_PROMPT' },
          { role: 'user', content: 'OUTER_USER_REQUEST' },
        ];

        // Outer turn 1: advances codex.messageCursor to 2.
        const turn1 = await cached.chat(outerMessages, outerTools);
        expect(turn1.toolCalls.map((c) => c.name)).toEqual(['generate_report']);

        // Nested skill sub-run: must receive full skill system/user prompt on a fresh thread
        // and clean up its own temp workingDirectory afterward.
        const env = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, { provider: cached });
        expect(env.ok).toBe(true);
        expect(threadCount).toBe(2);
        expect(threadDirs[1]).not.toBe(threadDirs[0]);
        await expect(access(threadDirs[1]!)).rejects.toThrow();
        const innerPrompt = threadPrompts.find((p) => p.threadIndex === 1)!.prompt;
        expect(innerPrompt).toContain('Copperhead system message (JSON)');
        expect(innerPrompt).toContain('read-only design report');

        // Replay sub-run via CachingProvider: increments shared hit counter on outer wrapper.
        const envCached = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, { provider: cached });
        expect(envCached.ok).toBe(true);
        expect(cached.cacheHits).toBe(1);
        expect(threadCount).toBe(2);

        // Outer turn 2: thread 0 resumes with only the new tool result (must NOT replay OUTER_USER_REQUEST).
        outerMessages.push(
          { role: 'assistant', content: turn1.text, toolCalls: turn1.toolCalls },
          { role: 'tool', toolCallId: 'outer-1', content: flatten(env) },
        );
        const turn2 = await cached.chat(outerMessages, outerTools);
        expect(turn2.text).toBe('outer done');
        const outerTurn2Prompt = threadPrompts.filter((p) => p.threadIndex === 0)[1]!.prompt;
        expect(outerTurn2Prompt).toContain('"callId":"outer-1"');
        expect(outerTurn2Prompt).not.toContain('OUTER_USER_REQUEST');

        await cached.close();
        await expect(access(threadDirs[0]!)).rejects.toThrow();
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
        await cleanup();
      }
    });
  });

  it('runSkillSubRun isolates session-resumed ClaudeCodeProvider and CursorProvider', async () => {
    await withStubbedChecks(async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      try {
        await runInit({ repoRoot: repo });
        const ctx = await makeCtx(repo);
        const outerTools: ToolSchema[] = availableTools(ctx).map((e) => e.schema);

        // ClaudeCodeProvider with sessionResume = true
        const ccCalls: Array<{ prompt: string; resume?: string }> = [];
        const cc = new ClaudeCodeProvider(
          undefined,
          (args) => {
            ccCalls.push({
              prompt: args.prompt,
              ...(args.options?.resume ? { resume: args.options.resume } : {}),
            });
            const idx = ccCalls.length;
            const reply =
              idx === 2
                ? [
                  '```json',
                  '{"tool":"run_erc","args":{}}',
                  '```',
                  '```json',
                  '{"tool":"run_drc","args":{}}',
                  '```',
                  '```json',
                  '{"tool":"check_drift","args":{}}',
                  '```',
                ].join('\n')
                : 'outer reply';
            return (async function* () {
              yield { type: 'system', session_id: idx === 2 ? 'cc-child' : 'cc-parent' };
              yield { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } };
              yield { type: 'result', usage: { input_tokens: 1, output_tokens: 1 } };
            })();
          },
          undefined,
          true,
        );
        const ccMsgs: Msg[] = [
          { role: 'system', content: 'OUTER_SYS' },
          { role: 'user', content: 'OUTER_REQ' },
        ];
        await cc.chat(ccMsgs, outerTools);
        const ccEnv = await dispatchToolResult(ctx, 'generate_report', {}, { provider: cc });
        expect(ccEnv.ok).toBe(true);
        ccMsgs.push(
          { role: 'assistant', content: 'outer reply', toolCalls: [] },
          { role: 'user', content: 'OUTER_FOLLOWUP' },
        );
        await cc.chat(ccMsgs, outerTools);
        expect(ccCalls[0]!.resume).toBeUndefined();
        expect(ccCalls[1]!.resume).toBeUndefined();
        expect(ccCalls[1]!.prompt).toContain('Execute this skill');
        expect(ccCalls[2]!.resume).toBe('cc-parent');
        expect(ccCalls[2]!.prompt).toContain('OUTER_FOLLOWUP');
        expect(ccCalls[2]!.prompt).not.toContain('OUTER_REQ');
        await cc.close();

        // CursorProvider with sessionResume = true
        const curCalls: Array<{ prompt: string; resume?: string }> = [];
        const cur = new CursorProvider(
          undefined,
          async (args) => {
            curCalls.push({ prompt: args.prompt, ...(args.resume ? { resume: args.resume } : {}) });
            const idx = curCalls.length;
            const text =
              idx === 2
                ? [
                  '```json',
                  '{"tool":"run_erc","args":{}}',
                  '```',
                  '```json',
                  '{"tool":"run_drc","args":{}}',
                  '```',
                  '```json',
                  '{"tool":"check_drift","args":{}}',
                  '```',
                ].join('\n')
                : 'outer reply';
            return { text, sessionId: idx === 2 ? 'cur-child' : 'cur-parent', usage: { inputTokens: 1, outputTokens: 1 } };
          },
          true,
        );
        const curMsgs: Msg[] = [
          { role: 'system', content: 'OUTER_SYS' },
          { role: 'user', content: 'OUTER_REQ' },
        ];
        await cur.chat(curMsgs, outerTools);
        const curEnv = await dispatchToolResult(ctx, 'generate_report', {}, { provider: cur });
        expect(curEnv.ok).toBe(true);
        curMsgs.push(
          { role: 'assistant', content: 'outer reply', toolCalls: [] },
          { role: 'user', content: 'OUTER_FOLLOWUP' },
        );
        await cur.chat(curMsgs, outerTools);
        expect(curCalls[0]!.resume).toBeUndefined();
        expect(curCalls[1]!.resume).toBeUndefined();
        expect(curCalls[1]!.prompt).toContain('Execute this skill');
        expect(curCalls[2]!.resume).toBe('cur-parent');
        expect(curCalls[2]!.prompt).toContain('OUTER_FOLLOWUP');
        expect(curCalls[2]!.prompt).not.toContain('OUTER_REQ');
        await cur.close();
      } finally {
        await cleanup();
      }
    });
  });

  it('CachingProvider around a stateless provider reuses the same instance without closing it', async () => {
    await withStubbedChecks(async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'copperhead-skill-stateless-cache-'));
      try {
        await runInit({ repoRoot: repo });
        const ctx = await makeCtx(repo);
        let chats = 0;
        let closes = 0;
        const inner: Provider = {
          name: 'stateless',
          async chat() {
            chats++;
            return reportTurn();
          },
          async close() {
            closes++;
          },
        };
        const cached = new CachingProvider(inner, cacheDir);
        expect(cached.isolated()).toBe(cached);

        const env = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, { provider: cached });
        expect(env.ok).toBe(true);
        expect(chats).toBe(1);
        expect(closes).toBe(0);
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
        await cleanup();
      }
    });
  });

  it('a hung isolated child closes only the child provider on timeout', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      ctx.config.turnTimeoutMs = 10;
      let parentCloses = 0;
      let childCloses = 0;
      let childCalls = 0;
      const parent: Provider = {
        name: 'isolated-parent',
        async chat() {
          throw new Error('parent chat must not be called');
        },
        async close() {
          parentCloses++;
        },
        isolated() {
          return {
            name: 'isolated-child',
            async chat() {
              childCalls++;
              return new Promise<Turn>(() => {});
            },
            async close() {
              childCloses++;
            },
          };
        },
      };
      const env = await dispatchToolResult(ctx, 'generate_report', {}, { provider: parent });
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('exception');
      expect(flatten(env)).toContain('turn exceeded');
      expect(childCalls).toBe(4);
      // 4 watchdog timeout aborts + 1 final subProvider teardown in finally
      expect(childCloses).toBe(5);
      expect(parentCloses).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('an isolated child whose close() rejects still returns the completed skill envelope', async () => {
    await withStubbedChecks(async () => {
      const { repo, cleanup } = await tempFixtureRepo();
      try {
        await runInit({ repoRoot: repo });
        const ctx = await makeCtx(repo);
        let childCloseCalls = 0;
        const parent: Provider = {
          name: 'isolated-parent',
          async chat() {
            throw new Error('parent chat must not be called');
          },
          isolated() {
            return {
              name: 'isolated-child',
              async chat() {
                return reportTurn();
              },
              async close() {
                childCloseCalls++;
                throw new Error('cleanup failed');
              },
            };
          },
        };
        const env = await dispatchToolResult(ctx, 'generate_report', { scope: 'all' }, { provider: parent });
        expect(env.ok).toBe(true);
        expect(env.summary).toBe('design report');
        expect(childCloseCalls).toBe(1);
      } finally {
        await cleanup();
      }
    });
  });
});

describe('skill CLI', () => {
  it('catalogNameFromCli maps kebab to underscore', () => {
    expect(catalogNameFromCli('generate-report')).toBe('generate_report');
  });

  it('listSkills is LLM-free and includes generate_report', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const runs = path.join(repo, '.copperhead', 'runs');
      expect(existsSync(runs)).toBe(false);
      const listed = await listSkills(repo);
      expect(listed.some((s) => s.name === 'generate_report' && s.available)).toBe(true);
      expect(existsSync(runs)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('closes the provider after a skill run, on both the ok and the failing path', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      // A saved-login provider owns a temp working directory; leaving it behind
      // is the I8 disk-fill mode runAgentLoop's finally exists to prevent, and
      // `skill run` has no agent loop to inherit that from.
      let closes = 0;
      const provider: Provider = {
        name: 'closable',
        async chat() {
          throw new Error('provider 502');
        },
        async close() {
          closes++;
        },
      };
      const failed = await runSkillCli({ repoRoot: repo, name: 'generate-report', provider, json: false });
      expect(failed.code).toBe(1);
      expect(failed.text).toContain('provider 502');
      expect(closes).toBe(1);

      // The throw path (unknown skill) must not leak the provider it already built.
      await expect(
        runSkillCli({ repoRoot: repo, name: 'banana', provider, json: false }),
      ).rejects.toThrow(/unknown skill/);
      expect(closes).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it('a provider whose close throws still yields the run result', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const warnings: string[] = [];
      const provider: Provider = {
        name: 'grumpy',
        async chat() {
          return { text: 'done', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
        async close() {
          throw new Error('cleanup exploded');
        },
      };
      const res = await runSkillCli({
        repoRoot: repo,
        name: 'generate-report',
        provider,
        json: false,
        warn: (l) => warnings.push(l),
      });
      expect(res.code).toBe(1);
      expect(warnings.join('\n')).toContain('cleanup exploded');
    } finally {
      await cleanup();
    }
  });

  it('formats the JSON skill envelope', () => {
    const text = formatSkillEnvelope({ ok: true, summary: 'report', viewHint: 'diagnostic' }, true);
    expect(JSON.parse(text)).toMatchObject({ ok: true, summary: 'report' });
  });

  it('unknown skill names the name', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      await expect(
        runSkill({ repoRoot: repo, name: 'does-not-exist', provider: new ScriptedProvider([]) }),
      ).rejects.toThrow(/does-not-exist/);
    } finally {
      await cleanup();
    }
  });

  // `runSkill` resolves through the module singleton by design, so closing a
  // gate on it is the only seam that reaches the "unavailable" branch. Capture
  // and restore bracket the whole body — including the fixture — so no assertion
  // can leave the singleton (or a temp repo) behind for the next test.
  it('names a registered skill that is unavailable in the current repo', async () => {
    const skill = registry.get('generate_report');
    if (skill?.kind !== 'skill') throw new Error('generate_report is not a registered skill');
    const gate = skill.gate;
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      skill.gate = () => false;
      await expect(
        runSkill({ repoRoot: repo, name: 'generate-report', provider: new ScriptedProvider([]) }),
      ).rejects.toThrow(/not available in this repo/);
    } finally {
      skill.gate = gate;
      await cleanup();
    }
    expect(registry.get('generate_report')?.gate).toBe(gate);
  });

  it('run without a key names the missing env', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const saved = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      COPPERHEAD_MODEL: process.env.COPPERHEAD_MODEL,
    };
    try {
      await runInit({ repoRoot: repo });
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.COPPERHEAD_MODEL;
      await expect(providerForSkillRun(repo)).rejects.toThrow(/API_KEY|login|no model/);
    } finally {
      if (saved.OPENAI_API_KEY !== undefined) process.env.OPENAI_API_KEY = saved.OPENAI_API_KEY;
      if (saved.ANTHROPIC_API_KEY !== undefined) process.env.ANTHROPIC_API_KEY = saved.ANTHROPIC_API_KEY;
      if (saved.COPPERHEAD_MODEL !== undefined) process.env.COPPERHEAD_MODEL = saved.COPPERHEAD_MODEL;
      await cleanup();
    }
  });

  it('copperhead --help lists skill', async () => {
    const res = await execa(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--help'], {
      cwd: ROOT,
      reject: false,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(res.stdout).toMatch(/\bskill\b/);
  }, 60_000);

  it('skill list works without API keys', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const res = await execa(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--repo', repo, 'skill', 'list'], {
        cwd: ROOT,
        reject: false,
        env: { NO_COLOR: '1' },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toMatch(/generate-report|generate_report/);
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('CLI catch paths print friendly errors without stack traces', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const unknown = await execa(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', '--repo', repo, 'skill', 'run', 'does-not-exist', '--model', 'codex'],
        { cwd: ROOT, reject: false, env: { ...process.env, NO_COLOR: '1' } },
      );
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain('does-not-exist');
      expect(unknown.stderr).not.toMatch(/\n\s+at /);

      await writeFile(path.join(repo, '.copperhead', 'config.json'), '{not-json', 'utf8');
      const brokenList = await execa(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', '--repo', repo, 'skill', 'list'],
        { cwd: ROOT, reject: false, env: { ...process.env, NO_COLOR: '1' } },
      );
      expect(brokenList.exitCode).toBe(1);
      expect(brokenList.stderr.length).toBeGreaterThan(0);
      expect(brokenList.stderr).not.toMatch(/\n\s+at /);
    } finally {
      await cleanup();
    }
  }, 60_000);
});
