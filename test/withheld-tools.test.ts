import { describe, it, expect } from 'vitest';
import { execa } from 'execa';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runAgentLoop } from '../src/agent/loop.js';
import { availableTools, dispatchToolResult, registry } from '../src/agent/tools.js';
import { flatten } from '../src/agent/envelope.js';
import { buildSystemPrompt } from '../src/agent/prompts.js';
import { routerPromptNote } from '../src/commands/layout-route.js';
import { detectWithheldCalls, parseToolCalls, renderUndispatched } from '../src/agent/providers/tool-protocol.js';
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

  it('the routing note for a machine with a router says the stage has no auto_route, and never to call it', () => {
    // called directly, so the router-available text is checked on every machine, not only where discoverRouter finds Java and Freerouting
    const note = routerPromptNote({ ok: true, engine: 'freerouting', version: '2.6.0', python: { path: '/usr/bin/python3', version: '10.0.8' } });
    expect(note).toContain('This stage has no auto_route');
    expect(note).not.toContain('call auto_route');
  });

  it('a reply that ran nothing is matched to the withheld tool it names, and only then', () => {
    const catalog = new Set(['propose_change', 'read_file', 'edit_file']);
    const lone = '```json\n{"tool":"auto_route","args":{}}\n```';
    expect(detectWithheldCalls(lone, catalog, withheld)).toEqual({ unavailable: ['auto_route'], malformed: [] });
    // the other calls in it ride along, so each gets its own line
    const both = '```json\n{"tool":"auto_route","args":{}}\n```\n```json\n{"tool":"write_file","args":{}}\n```';
    expect(detectWithheldCalls(both, catalog, withheld)).toEqual({ unavailable: ['auto_route', 'write_file'], malformed: [] });
    // nothing withheld named, no withheld tools, or prose: the provider's own nudge stands
    expect(detectWithheldCalls('```json\n{"tool":"write_file","args":{}}\n```', catalog, withheld)).toBeUndefined();
    expect(detectWithheldCalls(lone, catalog, undefined)).toBeUndefined();
    expect(detectWithheldCalls('auto_route is not available here, so I will place and finish.', catalog, withheld)).toBeUndefined();
    expect(detectWithheldCalls(null, catalog, withheld)).toBeUndefined();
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

  it('a text-protocol reply holding only a withheld call is told why, not sent back to propose_change', async () => {
    const { repo, cleanup } = await initializedRepo();
    try {
      const board = (await loadConfig(repo)).board!;
      const before = await readFile(path.join(repo, board), 'utf8');
      const block = (...calls: object[]) => calls.map((c) => '```json\n' + JSON.stringify(c) + '\n```').join('\n');
      // what a claude-code or cursor model writes, parsed the way those providers parse it
      const replies = [
        block(
          { tool: 'propose_change', args: { id: 'place', why: 'w', what_changes: '- place parts', tasks: '- [ ] place' } },
          { tool: 'validate_change', args: {} },
        ),
        // alone, after unlock: nothing parses, since auto_route is not in the catalog
        block({ tool: 'auto_route', args: {} }),
        // beside a call that runs
        block({ tool: 'read_file', args: { path: 'docs/DECISIONS.md' } }, { tool: 'auto_route', args: {} }),
        block({ tool: 'finish', args: { outcome: 'refuse', summary: 'stop' } }),
      ];
      const seen: Msg[][] = [];
      let i = 0;
      let n = 0;
      const provider: Provider = {
        name: 'scripted-text',
        async chat(messages: Msg[], tools: ToolSchema[]): Promise<Turn> {
          seen.push([...messages]);
          const parsed = parseToolCalls(replies[Math.min(i++, replies.length - 1)]!, () => `t-${++n}`, new Set(tools.map((t) => t.name)));
          return {
            text: parsed.text,
            toolCalls: parsed.toolCalls,
            usage: { inputTokens: 100, outputTokens: 10 },
            ...(parsed.nudge ? { nudge: parsed.nudge } : {}),
            ...(parsed.undispatched ? { undispatched: parsed.undispatched } : {}),
          };
        },
      };
      const result = await runAgentLoop({ repoRoot: repo, request: 'place the parts', model: 'gpt-5', provider, maxTurns: 5, log: () => {}, withheldTools: { auto_route: WHY } });

      const lastUser = (msgs: Msg[]) => [...msgs].reverse().find((m) => m.role === 'user')!.content;
      const reason = `- "auto_route": not part of this run, and it will not appear: ${WHY}`;
      // the lone call: the next turn reads the reason, not the edit-lock advice
      expect(lastUser(seen[2]!)).toContain(reason);
      expect(lastUser(seen[2]!)).not.toContain('propose_change');
      // beside a call that ran: the same reason, after that call's result
      expect(lastUser(seen[3]!)).toContain(reason);
      expect(seen).toHaveLength(4);
      expect(result.exitPath).not.toBe('stalled');
      expect(await readFile(path.join(repo, board), 'utf8')).toBe(before);
    } finally {
      await cleanup();
    }
  }, 120_000);
});
