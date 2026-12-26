import { describe, it, expect, vi } from 'vitest';
import { mkdir, readFile, writeFile, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { runAgentLoop, type RunOptions } from '../src/agent/loop.js';
import type { ChatOpts, Msg, Provider, Turn } from '../src/agent/types.js';
import { InteractiveRenderer, makeRenderer, plainRenderer } from '../src/agent/render.js';
import { isColorEnabled, setColorEnabled, stageLine, toolLine } from '../src/agent/theme.js';
import { tempFixtureRepo } from './helpers.js';
import * as openspec from '../src/openspec/cli.js';
import { parseToolCalls } from '../src/agent/providers/tool-protocol.js';
import { fromResponsesOutput } from '../src/agent/providers/openai.js';

/** Replays a fixed script of turns; the last turn repeats forever. */
class ScriptedProvider implements Provider {
  readonly name = 'scripted';
  private i = 0;
  constructor(private readonly turns: Turn[]) {}
  async chat(): Promise<Turn> {
    const t = this.turns[Math.min(this.i, this.turns.length - 1)]!;
    this.i++;
    return t;
  }
}

const spin = (id: string): Turn => ({
  text: 'still working',
  toolCalls: [{ id, name: 'bogus_tool', args: {} }],
  usage: { inputTokens: 1000, outputTokens: 200 },
});

const finishTurn = (outcome: 'done' | 'refuse', summary: string): Turn => ({
  text: null,
  toolCalls: [{ id: 'fin', name: 'finish', args: { outcome, summary } }],
  usage: { inputTokens: 500, outputTokens: 100 },
});

function loopOpts(repo: string, provider: Provider, lines: string[], extra: Partial<RunOptions> = {}): RunOptions {
  return {
    repoRoot: repo,
    request: 'observability test run',
    model: 'gpt-5',
    provider,
    log: (l) => lines.push(l),
    meta: { command: 'do', modelSource: 'flag', version: '9.9.9', kicadCliVersion: '9.0.0' },
    ...extra,
  };
}

async function transcriptEvents(dir: string): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const raw = await readFile(path.join(dir, 'transcript.jsonl'), 'utf8');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
}

describe('run metadata on the three surfaces (tasks 3.2/3.4)', () => {
  it('run-start carries the full block and the CLI header precedes turn 1 (AC-8.1/8.4)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const lines: string[] = [];
      const res = await runAgentLoop(loopOpts(repo, new ScriptedProvider([spin('a')]), lines, { maxTurns: 2 }));

      const events = await transcriptEvents(res.transcriptDir);
      const start = events.find((e) => e.type === 'run-start')!.data;
      // pre-existing field names survive (AC-8.1)
      expect(start.request).toBe('observability test run');
      expect(start.model).toBe('gpt-5');
      expect(start.provider).toBe('scripted');
      expect(start.modelSource).toBe('flag');
      expect(start.command).toBe('do');
      expect((start.versions as Record<string, unknown>).copperhead).toBe('9.9.9');
      expect((start.versions as Record<string, unknown>).kicadCli).toBe('9.0.0');
      expect((start.config as Record<string, unknown>).schematic).toBeNull();
      expect((start.config as Record<string, unknown>).maxTurns).toBe(2);
      expect((start.git as Record<string, unknown>).commit).toBeTruthy();

      // header before the first turn marker, then markers with cumulative tokens
      const headerIdx = lines.findIndex((l) => l.startsWith('copperhead v9.9.9'));
      const turn1Idx = lines.findIndex((l) => l.startsWith('[turn 1/2'));
      expect(headerIdx).toBeGreaterThanOrEqual(0);
      expect(turn1Idx).toBeGreaterThan(headerIdx);
      expect(lines).toContain('[turn 1/2 · 0 in / 0 out]');
      expect(lines).toContain('[turn 2/2 · 1.0k in / 200 out]');
      // plain mode: zero ANSI escapes (AC-8.9)
      expect(lines.join('\n')).not.toContain('\x1b');

      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      expect(summary).toContain('## Environment');
      expect(summary).toContain('schematic null');
    } finally {
      await cleanup();
    }
  });
});

describe('exit paths and run-end addenda (task 4.6)', () => {
  it('turn-budget exhaustion is machine-readable (AC-8.5)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const lines: string[] = [];
      const res = await runAgentLoop(loopOpts(repo, new ScriptedProvider([spin('a')]), lines, { maxTurns: 2 }));
      expect(res.outcome).toBe('failure');
      expect(res.exitPath).toBe('turn-budget-exhausted');

      const events = await transcriptEvents(res.transcriptDir);
      const end = events.find((e) => e.type === 'run-end')!.data;
      expect(end.exitPath).toBe('turn-budget-exhausted');
      expect(end.turnsUsed).toBe(2);
      expect(end.maxTurns).toBe(2);
      expect((end.perTurn as unknown[]).length).toBe(2);
      expect(end.tokensIn).toBe(2000);
      expect(end.tokensOut).toBe(400);

      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      expect(summary).toContain('## Run stats');
      expect(summary).toContain('turn-budget-exhausted');
      expect(summary).toContain('**Turns:** 2 / 2');
      // final outcome line is last
      expect(lines[lines.length - 1]).toContain('turn-budget-exhausted');
    } finally {
      await cleanup();
    }
  });

  it('run-end totals the cached share of input when the provider reports it (AC-8.5)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      // Turn 1 writes the prompt to the cache; turn 2 reads it back.
      const cold: Turn = { ...spin('a'), usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, cacheWriteTokens: 950 } };
      const warm: Turn = { ...spin('b'), usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 800 } };
      const res = await runAgentLoop(loopOpts(repo, new ScriptedProvider([cold, warm]), [], { maxTurns: 2 }));
      const end = (await transcriptEvents(res.transcriptDir)).find((e) => e.type === 'run-end')!.data;
      expect(end.tokensIn).toBe(2000);
      expect(end.cachedTokensIn).toBe(800);
      expect(end.cacheWriteTokensIn).toBe(950);
      expect(end.perTurn).toEqual([
        { turn: 1, in: 1000, out: 200, cached: 0, written: 950 },
        { turn: 2, in: 1000, out: 200, cached: 800 },
      ]);
      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      // The summary carries the same breakdown as run-end: totals and every turn.
      expect(summary).toMatch(/in \(800 cached, 950 written\) \//);
      expect(summary).toContain('1: 1000/200 (0 cached, 950 written)');
      expect(summary).toContain('2: 1000/200 (800 cached)');
    } finally {
      await cleanup();
    }
  });

  it('run-end carries no cache figures when the provider never reports them (AC-8.5)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const res = await runAgentLoop(loopOpts(repo, new ScriptedProvider([spin('a')]), [], { maxTurns: 1 }));
      const end = (await transcriptEvents(res.transcriptDir)).find((e) => e.type === 'run-end')!.data;
      expect(end).not.toHaveProperty('cachedTokensIn');
      expect(end).not.toHaveProperty('cacheWriteTokensIn');
    } finally {
      await cleanup();
    }
  });

  it('a refusal records exitPath refused (AC-8.5)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const provider = new ScriptedProvider([finishTurn('refuse', 'violates the sleep-current budget')]);
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 3 }));
      expect(res.outcome).toBe('refused');
      expect(res.exitPath).toBe('refused');
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.find((e) => e.type === 'run-end')!.data.exitPath).toBe('refused');
    } finally {
      await cleanup();
    }
  });

  it.each(['do', 'repl'] as const)('%s preserves partially staged work and reports the open change (#625)', async (command) => {
    const { repo, cleanup } = await tempFixtureRepo();
    const git = async (...args: string[]) => (await execa('git', args, { cwd: repo })).stdout;
    const validate = vi.spyOn(openspec, 'openspecValidate').mockResolvedValue({ ok: true, output: '' });
    const archive = vi.spyOn(openspec, 'openspecArchive').mockResolvedValue({ ok: true, output: '' });
    try {
      await mkdir(path.join(repo, 'openspec'));
      await writeFile(path.join(repo, 'openspec/config.yaml'), 'schema: spec-driven\n');
      await mkdir(path.join(repo, 'docs'));
      const spec = path.join(repo, 'docs/SPEC.md');
      await writeFile(spec, 'initial\n');
      await git('add', '-A');
      await git('commit', '-qm', 'docs');
      await writeFile(spec, 'staged\n');
      await git('add', 'docs/SPEC.md');
      await writeFile(spec, 'staged\nuser draft\n');
      await writeFile(path.join(repo, 'notes.txt'), 'private\n');
      const head = await git('rev-parse', 'HEAD');
      const index = await git('write-tree');
      const usage = { inputTokens: 10, outputTokens: 5 };
      const provider = new ScriptedProvider([
        {
          text: null,
          usage,
          toolCalls: [
            { id: 'p', name: 'propose_change', args: { id: 'edit-docs', why: 'w', what_changes: '- docs', tasks: '- [ ] edit' } },
            { id: 'v', name: 'validate_change', args: {} },
          ],
        },
        {
          text: null,
          usage,
          toolCalls: [
            { id: 'e', name: 'edit_file', args: { path: 'docs/SPEC.md', old_string: 'staged', new_string: 'updated' } },
            { id: 'w', name: 'write_file', args: { path: 'docs/agent.md', content: 'agent work\n' } },
            { id: 'd', name: 'check_drift', args: {} },
          ],
        },
        finishTurn('done', 'docs updated'),
      ]);
      const lines: string[] = [];
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { allowDirty: true, maxTurns: 3, meta: { command } }));
      expect(res.outcome).toBe('success');
      expect(res.commit).toBeNull();
      expect(await git('rev-parse', 'HEAD')).toBe(head);
      expect(await git('write-tree')).toBe(index);
      expect(await readFile(spec, 'utf8')).toBe('updated\nuser draft\n');
      expect(await readFile(path.join(repo, 'docs/agent.md'), 'utf8')).toBe('agent work\n');
      expect(await git('status', '--short', 'notes.txt')).toBe('?? notes.txt');
      expect(archive).not.toHaveBeenCalled();
      expect(lines.join('\n')).toContain('left uncommitted');
      expect(lines.join('\n')).not.toContain('will commit');
      const event = (await transcriptEvents(res.transcriptDir)).find((e) => e.type === 'commit-skipped');
      expect(event?.data).toMatchObject({ changeId: 'edit-docs', files: ['docs/SPEC.md', 'docs/agent.md'] });
      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      for (const output of [lines.at(-1), summary]) {
        expect(output).toContain('Files touched: docs/SPEC.md, docs/agent.md');
        expect(output).toContain('OpenSpec change edit-docs is still active');
        expect(output).toContain('After committing, run: openspec archive edit-docs --yes');
      }

      if (command === 'repl') {
        // Exhaust the next turn's budget after editing the same line again.
        const next = new ScriptedProvider([
          { text: null, usage, toolCalls: [
            { id: 'p', name: 'propose_change', args: { id: 'retry-docs', why: 'w', what_changes: '- docs', tasks: '- [ ] edit' } },
            { id: 'v', name: 'validate_change', args: {} },
          ] },
          { text: null, usage, toolCalls: [
            { id: 'e', name: 'edit_file', args: { path: 'docs/SPEC.md', old_string: 'updated', new_string: 'discard' } },
          ] },
        ]);
        const failed = await runAgentLoop(loopOpts(repo, next, [], { allowDirty: true, maxTurns: 2, meta: { command } }));
        expect(failed.exitPath).toBe('turn-budget-exhausted');
        expect(await git('show', 'stash@{0}:docs/SPEC.md')).toBe('discard\nuser draft');
        expect(await git('write-tree')).toBe(index);
        expect(await git('rev-parse', 'HEAD')).toBe(head);
        expect(await readFile(spec, 'utf8')).toBe('updated\nuser draft\n');
        expect(await readFile(path.join(repo, 'docs/agent.md'), 'utf8')).toBe('agent work\n');
        expect(await git('status', '--short', 'notes.txt')).toBe('?? notes.txt');
      }
    } finally {
      validate.mockRestore();
      archive.mockRestore();
      await cleanup();
    }
  });

  it.each([
    ['do', false, true],
    ['repl', true, false],
    ['create', true, true],
  ] as const)('%s with allowDirty and untracked work = %s commits = %s (#625)', async (command, dirty, commits) => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, 'docs'));
      if (dirty) {
        await execa('git', ['config', 'status.showUntrackedFiles', 'no'], { cwd: repo });
        await writeFile(path.join(repo, command === 'create' ? 'docs/SPEC.md' : 'draft.txt'), 'draft\n');
      }
      const provider = new ScriptedProvider([finishTurn('done', 'done')]);
      const res = await runAgentLoop(loopOpts(repo, provider, [], { allowDirty: true, meta: { command } }));
      expect(res.outcome).toBe('success');
      expect(Boolean(res.commit)).toBe(commits);
    } finally {
      await cleanup();
    }
  });

  it('commit failure is a reported outcome, not a crash (AC-8.6)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      // docs/ must exist for the changelog write; commit it so preflight is clean
      await mkdir(path.join(repo, 'docs'), { recursive: true });
      await writeFile(path.join(repo, 'docs', 'DECISIONS.md'), '# Decisions\n', 'utf8');
      await execa('git', ['add', '-A'], { cwd: repo });
      await execa('git', ['commit', '-q', '-m', 'docs'], { cwd: repo });
      // a failing pre-commit hook makes the end-of-run `git commit` exit non-zero
      const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
      await writeFile(hook, '#!/bin/sh\necho "check failed" >&2\nexit 1\n', 'utf8');
      await chmod(hook, 0o755);

      const lines: string[] = [];
      const provider = new ScriptedProvider([finishTurn('done', 'all good')]);
      // must resolve, not reject: no unhandled stack trace (AC-8.6)
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { maxTurns: 3 }));
      expect(res.outcome).toBe('failure');
      expect(res.exitPath).toBe('commit-failed');

      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      expect(summary).toContain('commit-failed');
      expect(summary).toContain('commit failed:');
      // rolled back per the snapshot contract
      const { stdout: status } = await execa('git', ['status', '--porcelain'], { cwd: repo });
      expect(status).toBe('');
    } finally {
      await cleanup();
    }
  });

  it('a failed rollback still writes run-end and summary.md, not an unhandled throw', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const lines: string[] = [];
      // The provider call breaks the repo (deletes .git) then errors, so the
      // failure path's restore() throws too: fail() must survive it and still
      // land the summary — it matters most when the tree is in an unknown state.
      const provider: Provider = {
        name: 'scripted',
        chat: async () => {
          await rm(path.join(repo, '.git'), { recursive: true, force: true });
          throw new Error('provider exploded');
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { maxTurns: 2 }));
      expect(res.outcome).toBe('failure');
      expect(res.exitPath).toBe('provider-error');

      const events = await transcriptEvents(res.transcriptDir);
      expect(events.some((e) => e.type === 'restore-failed')).toBe(true);
      expect(events.some((e) => e.type === 'run-end')).toBe(true);

      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      expect(summary).toContain('ROLLBACK FAILED');
      expect(lines.join('\n')).toContain('rollback failed');
    } finally {
      await cleanup();
    }
  });
});

describe('a turn cut for fabricated tool results (#320)', () => {
  it('sends the notice after the real results and records the cut in the transcript', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const notice = 'Your last reply went on past its tool call and wrote 1 "[result of …]" block itself.';
      const seen: Msg[][] = [];
      const turns: Turn[] = [
        { ...spin('a'), notice, discarded: '[result of bogus_tool]\ninvented' },
        finishTurn('refuse', 'stop after one turn'),
      ];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          return turns[Math.min(seen.length - 1, turns.length - 1)]!;
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 3 }));
      expect(res.outcome).toBe('refused');

      const second = seen[1]!;
      const toolAt = second.findIndex((m) => m.role === 'tool' && m.toolCallId === 'a');
      const noticeAt = second.findIndex((m) => m.role === 'user' && m.content === notice);
      expect(toolAt).toBeGreaterThanOrEqual(0);
      expect(noticeAt).toBeGreaterThan(toolAt);

      const events = await transcriptEvents(res.transcriptDir);
      const cut = events.find((e) => e.type === 'fabricated-results')?.data;
      expect(cut?.notice).toBe(notice);
      expect(cut?.discarded).toBe('[result of bogus_tool]\ninvented');
    } finally {
      await cleanup();
    }
  });
});

describe('a call after an accepted finish in the same reply', () => {
  it('is answered, not run: the run ends on the checks finish passed', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const provider = new ScriptedProvider([
        {
          text: null,
          toolCalls: [
            { id: 'fin', name: 'finish', args: { outcome: 'done', summary: 'nothing to change' } },
            { id: 'late', name: 'check_drift', args: {} },
          ],
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]);
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 2 }));
      expect(res.outcome).toBe('success');
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.filter((e) => e.type === 'tool').map((e) => e.data.name)).toEqual(['finish']);
      expect(events.find((e) => e.type === 'tool-not-run')?.data).toMatchObject({ name: 'check_drift' });
    } finally {
      await cleanup();
    }
  });
});

describe('a turn that left tool calls undispatched (#306)', () => {
  it('names them after the real results and records them in the transcript', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const seen: Msg[][] = [];
      const turns: Turn[] = [
        { ...spin('a'), undispatched: { unavailable: ['write_file'], malformed: [] } },
        finishTurn('refuse', 'stop after one turn'),
      ];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          return turns[Math.min(seen.length - 1, turns.length - 1)]!;
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 3 }));
      expect(res.outcome).toBe('refused');

      const second = seen[1]!;
      const toolAt = second.findIndex((m) => m.role === 'tool' && m.toolCallId === 'a');
      const steerAt = second.findIndex((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('did not run'));
      expect(toolAt).toBeGreaterThanOrEqual(0);
      expect(steerAt).toBeGreaterThan(toolAt);
      // No proposal validated in this run, so write_file is still locked.
      expect(second[steerAt]!.content).toMatch(/"write_file": not in the tool catalog\. .*propose_change, then validate_change/);

      const events = await transcriptEvents(res.transcriptDir);
      expect(events.find((e) => e.type === 'undispatched-calls')?.data).toEqual({ unavailable: ['write_file'], malformed: [] });
    } finally {
      await cleanup();
    }
  });

  it('follows the edit lock: re-send after a same-reply unlock, unknown name after that', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const seen: Msg[][] = [];
      const usage = { inputTokens: 100, outputTokens: 10 };
      const turns: Turn[] = [
        {
          // The #306 reply: propose, validate and the write in one go. The write
          // was not in the turn's catalog, so the provider left it undispatched.
          text: null,
          toolCalls: [
            { id: 'p', name: 'propose_change', args: { id: 'c1', why: 'w', what_changes: '- x', tasks: '- [ ] t' } },
            { id: 'v', name: 'validate_change', args: {} },
          ],
          usage,
          undispatched: { unavailable: ['write_file'], malformed: [] },
        },
        { ...spin('b'), undispatched: { unavailable: ['edit_files'], malformed: [] } },
        finishTurn('refuse', 'stop here'),
      ];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          return turns[Math.min(seen.length - 1, turns.length - 1)]!;
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 4 }));
      expect(res.outcome).toBe('refused');

      const steers = (msgs: Msg[]) =>
        msgs.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('did not run')).map((m) => m.content as string);

      // validate_change ran in that same reply, so write_file is in the catalog now.
      expect(steers(seen[1]!)).toHaveLength(1);
      expect(steers(seen[1]!)[0]).toMatch(/"write_file": not in the tool catalog when you replied\. It is available now/);
      expect(steers(seen[1]!)[0]).not.toMatch(/propose_change/);

      // Edits are unlocked, so a name still absent is unknown, not locked.
      const later = steers(seen[2]!);
      expect(later).toHaveLength(2);
      expect(later[1]).toMatch(/"edit_files": not a tool in the catalog\. Use one of the available tools: .*write_file/);
      expect(later[1]).not.toMatch(/withheld until a proposal validates/);
    } finally {
      await cleanup();
    }
  }, 60_000);
});

describe('a finish in a reply that left calls undispatched (#296)', () => {
  it('is held back when an output-capped Responses reply dropped a call after it (AC-3.24)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const seen: Msg[][] = [];
      const lines: string[] = [];
      const cut = fromResponsesOutput({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [
          { type: 'function_call', status: 'completed', call_id: 'early', name: 'finish', arguments: '{"outcome":"done","summary":"wrote the spec"}' },
          { type: 'function_call', status: 'incomplete', call_id: 'w', name: 'write_file', arguments: '{"path":"docs/SPEC.md","content":"# Sp' },
        ],
      });
      const turns: Turn[] = [cut, finishTurn('done', 'nothing to change after all')];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          return turns[Math.min(seen.length - 1, turns.length - 1)]!;
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { maxTurns: 3 }));
      expect(res.outcome).toBe('success');
      expect(seen).toHaveLength(2);
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.find((e) => e.type === 'tool-not-run')?.data.result).toMatch(
        /^not run: finish was held back because "write_file" in this reply did not run/,
      );
      expect(events.find((e) => e.type === 'undispatched-calls')?.data).toMatchObject({ truncated: ['write_file'] });
      const note = seen[1]!.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('cut off at the output token limit'));
      expect(note?.content).toMatch(/"write_file": the reply was cut off at the output token limit before this call was complete/);
    } finally {
      await cleanup();
    }
  });

  it('is answered, not run, and the note names the calls; a later finish ends the run', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const seen: Msg[][] = [];
      const lines: string[] = [];
      const turns: Turn[] = [
        {
          text: null,
          toolCalls: [{ id: 'early', name: 'finish', args: { outcome: 'done', summary: 'wrote the spec' } }],
          usage: { inputTokens: 1, outputTokens: 1 },
          undispatched: { unavailable: ['write_file', 'write_file'], malformed: ['edit_file'] },
        },
        finishTurn('done', 'nothing to change after all'),
      ];
      const provider: Provider = {
        name: 'scripted',
        chat: async (messages) => {
          seen.push([...messages]);
          return turns[Math.min(seen.length - 1, turns.length - 1)]!;
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { maxTurns: 3 }));
      expect(res.outcome).toBe('success');
      expect(seen).toHaveLength(2);

      const events = await transcriptEvents(res.transcriptDir);
      const held = events.find((e) => e.type === 'tool-not-run');
      expect(held?.data).toMatchObject({ name: 'finish' });
      expect(held?.data.result).toMatch(/^not run: finish was held back because "write_file", "edit_file" in this reply did not run/);
      // Only the second reply's finish ran.
      expect(events.filter((e) => e.type === 'tool').map((e) => e.data.name)).toEqual(['finish']);

      // The model reads the held-back result, then the #306 note naming the calls.
      const second = seen[1]!;
      const resultAt = second.findIndex((m) => m.role === 'tool' && m.toolCallId === 'early');
      const noteAt = second.findIndex((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('did not run'));
      expect(second[resultAt]!.content).toMatch(/held back/);
      expect(noteAt).toBeGreaterThan(resultAt);
      expect(lines.some((l) => l.includes('held back: write_file, edit_file did not run in this reply'))).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('holds back a refusal the same way', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const provider = new ScriptedProvider([
        { ...finishTurn('refuse', 'cannot do it'), undispatched: { unavailable: [], malformed: ['record_constraint'] } },
        finishTurn('refuse', 'cannot do it'),
      ]);
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 3 }));
      expect(res.outcome).toBe('refused');
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.filter((e) => e.type === 'tool-not-run').map((e) => e.data.name)).toEqual(['finish']);
      expect(events.filter((e) => e.type === 'tool').map((e) => e.data.name)).toEqual(['finish']);
    } finally {
      await cleanup();
    }
  });

  it('the #296 reply through the real parser: the write is not lost to a same-reply finish', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const call = (tool: string, args: Record<string, unknown>) => '```json\n' + JSON.stringify({ tool, args }) + '\n```';
      const write = call('write_file', { path: 'docs/NOTES.md', content: '# Notes\n\nSeeded by the spec stage.\n' });
      const replies = [
        // propose, validate, write and finish in one reply: write_file is not in the
        // catalog this turn was given, so the parser cannot dispatch it.
        [
          call('propose_change', { id: 'seed-notes', why: 'w', what_changes: '- docs/NOTES.md', tasks: '- [ ] write it' }),
          call('validate_change', {}),
          write,
          call('finish', { outcome: 'done', summary: 'notes written' }),
        ].join('\n'),
        [write, call('check_drift', {}), call('finish', { outcome: 'done', summary: 'notes written' })].join('\n'),
      ];
      let turn = 0;
      let seq = 0;
      const provider: Provider = {
        name: 'scripted-text-protocol',
        chat: async (_messages, tools) => {
          const catalog = new Set(tools.map((t) => t.name));
          const parsed = parseToolCalls(replies[Math.min(turn++, replies.length - 1)]!, () => `cc-${++seq}`, catalog);
          return { ...parsed, usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 4 }));
      expect(res.outcome).toBe('success');
      expect(turn).toBe(2);
      const committed = (await execa('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: repo })).stdout.split('\n');
      expect(committed).toContain('docs/NOTES.md');
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.find((e) => e.type === 'undispatched-calls')?.data).toEqual({ unavailable: ['write_file'], malformed: [] });
      expect(events.find((e) => e.type === 'tool-not-run')?.data).toMatchObject({ name: 'finish' });
    } finally {
      await cleanup();
    }
  }, 60_000);
});

describe('redaction of metadata surfaces (task 6.1)', () => {
  it('an sk- secret in a metadata field is redacted on both surfaces (AC-8.10)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const secret = 'sk-test1234567890abcdef';
      const res = await runAgentLoop(
        loopOpts(repo, new ScriptedProvider([spin('a')]), [], {
          maxTurns: 1,
          meta: { command: 'do', modelSource: 'flag', version: secret, kicadCliVersion: '9.0.0' },
        }),
      );
      const transcript = await readFile(path.join(res.transcriptDir, 'transcript.jsonl'), 'utf8');
      const summary = await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8');
      expect(transcript).not.toContain(secret);
      expect(summary).not.toContain(secret);
      expect(transcript).toContain('[REDACTED]');
      expect(summary).toContain('[REDACTED]');
    } finally {
      await cleanup();
    }
  });
});

describe('interactive renderer (task 5.7)', () => {
  it('redraws a status line in place and restores the cursor on finish (AC-8.8)', () => {
    let written = '';
    const fake = { write: (c: string) => (written += c), columns: 80 };
    const r = new InteractiveRenderer(fake);

    r.turnStart(1, 40, 0, 0);
    expect(written).toContain('\x1b[?25l'); // cursor hidden
    expect(written).toContain('turn 1/40');

    r.status('thinking');
    expect(written).toContain('thinking');

    r.log('hello above the status line');
    expect(written).toContain('\r\x1b[2K'); // clear-line before printing above
    expect(written).toContain('hello above the status line\n');

    r.finish('done · 1s');
    expect(written).toContain('done · 1s\n');
    expect(written).toContain('\x1b[?25h'); // cursor restored (also the Ctrl-C path)

    // between runs the renderer is idle: log lines pass through, no status line
    written = '';
    r.log('between stages');
    expect(written).toBe('between stages\n');

    // the next stage of a create pipeline re-arms it (AC-8.8)
    r.turnStart(1, 40, 0, 0);
    expect(written).toContain('\x1b[?25l');
    expect(written).toContain('turn 1/40');
    r.finish('stage done');
    expect(written).toContain('stage done\n');
    expect(written.endsWith('\x1b[?25h')).toBe(true); // cursor restored again
  });

  it('a renderer reused across two runs keeps rendering the second (create pipeline)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      let written = '';
      const fake = { write: (c: string) => (written += c), columns: 200 };
      const r = new InteractiveRenderer(fake);
      const opts = (): RunOptions =>
        loopOpts(repo, new ScriptedProvider([spin('a')]), [], { maxTurns: 1, renderer: r });
      await runAgentLoop(opts());
      const afterFirst = written.length;
      await runAgentLoop(opts());
      const second = written.slice(afterFirst);
      expect(second).toContain('copperhead v9.9.9'); // header still renders
      expect(second).toContain('turn 1/1'); // status line still renders
      expect(second).toContain('turn-budget-exhausted'); // outcome line still renders
    } finally {
      await cleanup();
    }
  });
});

describe('liveness heartbeat distinguishes slow from hung (5.1)', () => {
  it('plain renderer emits an elapsed + streamed line', () => {
    const lines: string[] = [];
    const r = plainRenderer((l) => lines.push(l));
    r.heartbeat({ elapsedMs: 90000, streamedChars: 44000 });
    expect(lines[0]).toContain('still working');
    expect(lines[0]).toContain('1m30s');
    expect(lines[0]).toContain('44.0k chars streamed');
    // before any output has streamed, it still signals liveness
    r.heartbeat({ elapsedMs: 20000, streamedChars: 0 });
    expect(lines[1]).toContain('20s elapsed');
    expect(lines[1]).toContain('no output yet');
  });

  it('interactive status line grows with streamed output, then clears next turn', () => {
    let written = '';
    const fake = { write: (c: string) => (written += c), columns: 200 };
    const r = new InteractiveRenderer(fake);
    r.turnStart(1, 40, 0, 0);
    r.status('thinking');
    r.heartbeat({ elapsedMs: 30000, streamedChars: 12300 });
    expect(written).toContain('~12.3k ch');
    // a fresh turn resets the streamed-output volume (no stale carryover)
    written = '';
    r.turnStart(2, 40, 1000, 200);
    expect(written).not.toContain('~12.3k ch');
    r.finish('done');
  });

  it('the loop fires a heartbeat while a slow provider turn is in flight', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      // Tiny interval so the test does not have to wait a real 30s.
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ heartbeatMs: 25 }), 'utf8');

      // Reports streamed output immediately, then stays "in flight" long enough
      // for several heartbeat intervals to fire before returning.
      class SlowStreamingProvider implements Provider {
        readonly name = 'scripted';
        async chat(_m: unknown, _t: unknown, opts?: ChatOpts): Promise<Turn> {
          opts?.onStream?.(12300);
          await new Promise((res) => setTimeout(res, 150));
          return spin('a');
        }
      }

      const lines: string[] = [];
      await runAgentLoop(loopOpts(repo, new SlowStreamingProvider(), lines, { maxTurns: 1, allowDirty: true }));
      const beats = lines.filter((l) => l.includes('still working'));
      expect(beats.length).toBeGreaterThan(0);
      expect(beats.some((l) => l.includes('12.3k'))).toBe(true);
    } finally {
      await cleanup();
    }
  });
});

describe('turn watchdog: inactivity deadline + hard cap', () => {
  /** Reports progress every 20ms (unless `silent`) and finishes after `runMs`,
   *  or keeps going until closed when `runMs` is null. */
  class StreamingProvider implements Provider {
    readonly name = 'scripted';
    calls = 0;
    private stops: Array<() => void> = [];
    constructor(private readonly plan: (call: number) => { runMs: number | null; silent?: boolean }) {}
    async chat(_m: unknown, _t: unknown, opts?: ChatOpts): Promise<Turn> {
      const { runMs, silent } = this.plan(++this.calls);
      return new Promise<Turn>((resolve, reject) => {
        let chars = 0;
        const tick = silent ? undefined : setInterval(() => opts?.onStream?.((chars += 100)), 20);
        const timer =
          runMs === null
            ? undefined
            : setTimeout(() => {
                clearInterval(tick);
                resolve(spin('a'));
              }, runMs);
        this.stops.push(() => {
          clearInterval(tick);
          clearTimeout(timer);
          reject(new Error('closed'));
        });
      });
    }
    async close(): Promise<void> {
      for (const stop of this.stops.splice(0)) stop();
    }
  }

  async function runWithConfig(provider: Provider, config: Record<string, number>) {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ heartbeatMs: 0, ...config }), 'utf8');
      const lines: string[] = [];
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { maxTurns: 1, allowDirty: true }));
      return { res, lines };
    } finally {
      await cleanup();
    }
  }

  it('lets a turn run past turnTimeoutMs while it keeps streaming progress', async () => {
    const provider = new StreamingProvider(() => ({ runMs: 300 }));
    const { lines } = await runWithConfig(provider, { turnTimeoutMs: 100, turnMaxMs: 5000 });
    expect(provider.calls).toBe(1);
    expect(lines.some((l) => l.includes('turnTimeoutMs'))).toBe(false);
  });

  it('still aborts and retries a turn that reports no progress for turnTimeoutMs', async () => {
    const provider = new StreamingProvider((call) => (call === 1 ? { runMs: null, silent: true } : { runMs: 10 }));
    const { lines } = await runWithConfig(provider, { turnTimeoutMs: 100, turnMaxMs: 5000 });
    expect(provider.calls).toBe(2);
    expect(lines.some((l) => l.includes('retrying (1/3)'))).toBe(true);
  });

  it('stops a turn still streaming at turnMaxMs and fails without resending it', async () => {
    const provider = new StreamingProvider(() => ({ runMs: null }));
    const { res } = await runWithConfig(provider, { turnTimeoutMs: 100, turnMaxMs: 300 });
    expect(provider.calls).toBe(1);
    expect(res.outcome).toBe('failure');
    expect(res.exitPath).toBe('provider-error');
    expect(res.summary).toContain('too large, not hung');
  });

  it('fails as provider-error once a silent turn has timed out on every retry', async () => {
    const provider = new StreamingProvider(() => ({ runMs: null, silent: true }));
    const { res } = await runWithConfig(provider, { turnTimeoutMs: 50, turnMaxMs: 5000 });
    expect(provider.calls).toBe(4); // the turn, then MAX_TURN_TIMEOUTS (3) retries
    expect(res.outcome).toBe('failure');
    expect(res.exitPath).toBe('provider-error');
    expect(res.summary).toContain('timed out 4×');
  });
});

describe('--json routes progress to stderr (AC-2.4/8.9)', () => {
  it('a --json renderer never writes progress to stdout', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const r = makeRenderer({ json: true, plain: false });
      r.log('progress line');
      r.turnStart(1, 2, 0, 0);
      r.finish('done');
      expect(err).toHaveBeenCalledWith('progress line');
      expect(err).toHaveBeenCalledWith('done');
      expect(log).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });
});

describe('interactive chrome theme (AC-8.8/8.9)', () => {
  it('plain helpers emit zero SGR when color is off', () => {
    setColorEnabled(false);
    expect(toolLine('run_erc', 'clean', true)).toBe('  ✓ run_erc  clean');
    expect(toolLine('edit_file', 'replaced 1 region', false)).toBe('  ▸ edit_file  replaced 1 region');
    expect(stageLine('spec-seed', 'running')).toBe('stage spec-seed: running');
    expect(toolLine('run_erc', 'clean', true)).not.toContain('\x1b');
  });

  it('interactive tool lines pick ✓ for clean results when color is on', () => {
    setColorEnabled(true);
    try {
      const line = toolLine('run_erc', 'ERC clean', true);
      expect(line).toContain('run_erc');
      expect(line).toContain('✓');
      expect(line).toContain('\x1b');
    } finally {
      setColorEnabled(false);
    }
  });

  it('viewHint styles the tool name: mutation reads differently from query (issue #246 Phase 0)', () => {
    setColorEnabled(true);
    try {
      const mutation = toolLine('edit_file', 'replaced 1 region', true, 'mutation');
      const query = toolLine('edit_file', 'replaced 1 region', true, 'query');
      expect(mutation).not.toBe(query);
      expect(mutation).toContain('edit_file');
    } finally {
      setColorEnabled(false);
    }
    // plain mode: hint changes nothing, the string contract stays byte-stable
    expect(toolLine('edit_file', 'replaced 1 region', true, 'mutation')).toBe(
      toolLine('edit_file', 'replaced 1 region', true, 'query'),
    );
  });

  it('makeRenderer(--plain) disables color so later stage lines stay zero-ANSI', () => {
    setColorEnabled(true);
    makeRenderer({ json: false, plain: true });
    expect(isColorEnabled()).toBe(false);
    expect(stageLine('layout', 'running')).toBe('stage layout: running');
  });

  it('interactive renderer toolResult uses the glyph form', () => {
    setColorEnabled(false);
    let written = '';
    const fake = { write: (c: string) => (written += c), columns: 120 };
    const r = new InteractiveRenderer(fake);
    r.turnStart(1, 10, 0, 0);
    r.toolResult('edit_file', 'replaced 1 region');
    expect(written).toContain('▸ edit_file');
    expect(written).not.toContain('[edit_file]');
    r.finish('done');
  });
});

describe('a refusal in the reply that unlocked the tools it lacked (#606)', () => {
  const usage = { inputTokens: 100, outputTokens: 10 };
  const propose = { id: 'p', name: 'propose_change', args: { id: 'outputs', why: 'w', what_changes: '- outputs/', tasks: '- [ ] export' } };
  const validate = { id: 'v', name: 'validate_change', args: {} };
  const refuse = (id: string) => ({ id, name: 'finish', args: { outcome: 'refuse', summary: 'the catalog has no Gerber export tool' } });
  /** Records each turn's messages and tool list, replaying `turns` (the last repeats). */
  const recording = (turns: Turn[]) => {
    const seen: { messages: Msg[]; tools: string[] }[] = [];
    const provider: Provider = {
      name: 'scripted',
      chat: async (messages, tools) => {
        seen.push({ messages: [...messages], tools: tools.map((t) => t.name) });
        return turns[Math.min(seen.length - 1, turns.length - 1)]!;
      },
    };
    return { seen, provider };
  };

  it('is answered, not run, naming the tools that appeared; a refusal in a later reply ends the run', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      // the live stage 6 reply: propose, validate, then refuse for want of export_outputs
      const { seen, provider } = recording([
        { text: 'The catalog lacks Gerber export tools.', toolCalls: [propose, validate, refuse('early')], usage },
        { text: null, toolCalls: [refuse('later')], usage },
      ]);
      const lines: string[] = [];
      const res = await runAgentLoop(loopOpts(repo, provider, lines, { maxTurns: 4 }));
      expect(res.outcome).toBe('refused');
      expect(seen).toHaveLength(2);
      expect(seen[0]!.tools).not.toContain('export_outputs');
      expect(seen[1]!.tools).toContain('export_outputs');
      // the prompt says the gated tools appear only after validation
      const system = String(seen[0]!.messages.find((m) => m.role === 'system')?.content);
      expect(system).toMatch(/export_outputs[^\n]*is absent from your tool list until validation passes/);
      expect(system).toContain('never refuse for want of a tool before validate_change has passed');

      const events = await transcriptEvents(res.transcriptDir);
      const held = events.find((e) => e.type === 'tool-not-run');
      expect(held?.data).toMatchObject({ name: 'finish' });
      expect(held?.data.result).toMatch(/^not run: this refusal was written before validate_change in this reply unlocked .*"export_outputs"/);
      expect(events.filter((e) => e.type === 'tool').map((e) => e.data.name)).toEqual(['propose_change', 'validate_change', 'finish']);
      const result = seen[1]!.messages.find((m) => m.role === 'tool' && m.toolCallId === 'early');
      expect(result?.content).toMatch(/Look at the tools you have now/);
      expect(lines.some((l) => /held back: written before .*export_outputs.* unlocked/.test(l))).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('ends the run when the reply unlocked nothing', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      // validate_change with no proposal fails, so the catalog is unchanged
      const { seen, provider } = recording([{ text: null, toolCalls: [validate, refuse('fin')], usage }]);
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 3 }));
      expect(res.outcome).toBe('refused');
      expect(seen).toHaveLength(1);
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.some((e) => e.type === 'tool-not-run')).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('does not hold back a done in the reply that unlocked tools', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const done = { id: 'fin', name: 'finish', args: { outcome: 'done', summary: 'nothing to change' } };
      const { seen, provider } = recording([{ text: null, toolCalls: [propose, validate, done], usage }, finishTurn('done', 'again')]);
      const res = await runAgentLoop(loopOpts(repo, provider, [], { maxTurns: 3 }));
      const events = await transcriptEvents(res.transcriptDir);
      expect(events.some((e) => e.type === 'tool-not-run')).toBe(false);
      // the first reply's finish was dispatched, whatever its own gates then said
      expect(events.filter((e) => e.type === 'tool').map((e) => e.data.name).slice(0, 3)).toEqual(['propose_change', 'validate_change', 'finish']);
      expect(seen[0]!.tools).not.toContain('export_outputs');
    } finally {
      await cleanup();
    }
  });
});
