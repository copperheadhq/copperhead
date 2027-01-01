import { describe, it, expect } from 'vitest';
import { execa } from 'execa';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runAgentLoop } from '../src/agent/loop.js';
import { availableTools, dispatchToolResult, registry } from '../src/agent/tools.js';
import { flatten } from '../src/agent/envelope.js';
import { buildSystemPrompt } from '../src/agent/prompts.js';
import { renderUndispatched } from '../src/agent/providers/tool-protocol.js';
import type { Msg, Provider, ToolSchema, Turn } from '../src/agent/types.js';
import type { RunContext } from '../src/agent/context.js';
import { Transcript } from '../src/agent/transcript.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import { loadConfig } from '../src/config.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

/**
 * AC-24.33: a run can withhold tools from its catalog whatever their gate, and
 * create's layout-draft withholds auto_route, since the pipeline routes the
 * placement once after finish. A withheld tool is never listed, never
 * dispatched, and never offered by the prompt; asking for one says why.
 */

const WHY = 'the pipeline routes the board after you finish';
const withheld = new Map([['auto_route', WHY]]);

async function makeCtx(repo: string, opts: { unlocked?: boolean; withheld?: ReadonlyMap<string, string> } = {}): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'withheld',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: opts.unlocked ?? false,
    changeId: null,
    proposalValidated: opts.unlocked ?? false,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    lastLegibility: null,
    lastScore: null,
    lastDrift: null,
    repairCycles: 0,
    finishRequest: null,
    ...(opts.withheld ? { withheldTools: opts.withheld } : {}),
  };
}

async function initializedRepo(): Promise<{ repo: string; cleanup: () => Promise<void> }> {
  const { repo, cleanup } = await tempFixtureRepo();
  await runInit({ repoRoot: repo, installHooks: false });
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-q', '-m', 'docs'], { cwd: repo });
  return { repo, cleanup };
}

describe('withheld tools (AC-24.33)', () => {
  it('a withheld tool is absent once edits unlock, while the other edit tools appear', async () => {
    const { repo, cleanup } = await initializedRepo();
    try {
      const open = availableTools(await makeCtx(repo, { unlocked: true })).map((t) => t.name);
      expect(open).toContain('auto_route');
      const names = registry.list(await makeCtx(repo, { unlocked: true, withheld })).map((e) => e.name);
      expect(names).not.toContain('auto_route');
      expect(names).toEqual(expect.arrayContaining(['move_footprint', 'edit_file', 'fill_zones']));
      expect(registry.conjunction(['auto_route'], await makeCtx(repo, { unlocked: true, withheld }))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('dispatching a withheld tool does nothing and gives the reason, not the proposal lock', async () => {
    const { repo, cleanup } = await initializedRepo();
    try {
      const board = (await loadConfig(repo)).board!;
      const before = await readFile(path.join(repo, board), 'utf8');
      for (const unlocked of [false, true]) {
        const ctx = await makeCtx(repo, { unlocked, withheld });
        const env = await dispatchToolResult(ctx, 'auto_route', {});
        expect(env.ok).toBe(false);
        expect(flatten(env)).toContain(`tool "auto_route" is not available (not part of this run: ${WHY})`);
        expect(flatten(env)).not.toContain('proposal validates');
        expect(ctx.filesTouched.size).toBe(0);
      }
      expect(await readFile(path.join(repo, board), 'utf8')).toBe(before);
    } finally {
      await cleanup();
    }
  });

  it('an undispatched call to a withheld tool is named with its reason, not sent back to propose_change', () => {
    const calls = { unavailable: ['auto_route', 'edit_file'], malformed: [] };
    const text = renderUndispatched(calls, new Set(['propose_change', 'read_file']), false, withheld);
    expect(text).toContain(`- "auto_route": not part of this run, and it will not appear: ${WHY}`);
    // the locked edit tool still gets the proposal advice, naming only itself
    expect(text).toContain('- "edit_file": not in the tool catalog. Edit and drafting tools are withheld until a proposal validates');
    expect(text).not.toMatch(/"auto_route", "edit_file"|"auto_route": not in the tool catalog/);
  });

  it('the system prompt leaves a withheld auto_route out of the write tools and never says to call it', async () => {
    const { repo, cleanup } = await initializedRepo();
    try {
      const config = await loadConfig(repo);
      const plain = await buildSystemPrompt(repo, config, {});
      expect(plain).toContain('call auto_route, which routes with the configured autorouter');
      expect(plain).toMatch(/Every tool that writes \([^)]*\bauto_route\b[^)]*\)/);
      const held = await buildSystemPrompt(repo, config, {}, { withheld });
      expect(held).not.toMatch(/Every tool that writes \([^)]*\bauto_route\b[^)]*\)/);
      expect(held).toMatch(/Every tool that writes \([^)]*\bmove_footprint\b[^)]*\)/);
      expect(held).not.toContain('call auto_route');
      expect(held).toContain('auto_route is not part of this run: the stage instructions say how the board gets routed.');
    } finally {
      await cleanup();
    }
  });

  it('a run with auto_route withheld never lists it to the provider, before or after unlock', async () => {
    const { repo, cleanup } = await initializedRepo();
    try {
      const board = (await loadConfig(repo)).board!;
      const before = await readFile(path.join(repo, board), 'utf8');
      const run = async (withheldTools?: Record<string, string>) => {
        const listed: string[][] = [];
        const seen: Msg[][] = [];
        const turns: Partial<Turn>[] = [
          {
            toolCalls: [
              { id: '', name: 'propose_change', args: { id: 'place', why: 'w', what_changes: '- place parts', tasks: '- [ ] place' } },
              { id: '', name: 'validate_change', args: {} },
            ],
          },
          // a native provider may still name a tool it was not given
          { toolCalls: [{ id: '', name: 'auto_route', args: {} }] },
          { toolCalls: [{ id: '', name: 'finish', args: { outcome: 'refuse', summary: 'stop' } }] },
        ];
        let i = 0;
        const provider: Provider = {
          name: 'scripted',
          async chat(messages: Msg[], tools: ToolSchema[]): Promise<Turn> {
            listed.push(tools.map((t) => t.name));
            seen.push([...messages]);
            const t = turns[Math.min(i, turns.length - 1)]!;
            i++;
            return { text: t.text ?? null, toolCalls: (t.toolCalls ?? []).map((c, j) => ({ ...c, id: `call-${i}-${j}` })), usage: { inputTokens: 100, outputTokens: 10 } };
          },
        };
        await runAgentLoop({ repoRoot: repo, request: 'place the parts', model: 'gpt-5', provider, maxTurns: 4, log: () => {}, ...(withheldTools ? { withheldTools } : {}) });
        return { listed, seen };
      };

      const held = await run({ auto_route: WHY });
      expect(held.listed.length).toBeGreaterThanOrEqual(2);
      expect(held.listed[1]).toContain('move_footprint');
      for (const names of held.listed) expect(names).not.toContain('auto_route');
      const system = held.seen[0]!.find((m) => m.role === 'system')!;
      expect(JSON.stringify(system)).not.toContain('call auto_route');
      expect(JSON.stringify(held.seen.at(-1))).toContain(`not part of this run: ${WHY}`);
      expect(await readFile(path.join(repo, board), 'utf8')).toBe(before);

      // the same run without it: auto_route appears with the other edit tools
      const plain = await run();
      expect(plain.listed[1]).toContain('auto_route');
    } finally {
      await cleanup();
    }
  }, 120_000);
});
