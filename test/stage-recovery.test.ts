import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execa } from 'execa';
import type { RunOptions, RunResult } from '../src/agent/loop.js';
import type { RefusalBlocker } from '../src/agent/context.js';
import type { SymbolLookup } from '../src/agent/recovery.js';
import {
  classifyAttempt,
  causeNote,
  NEAR_BUDGET_FRACTION,
  nextBudget,
  renderDecisionStop,
  isDocsOnlyStage,
  appendSummaryNote,
  verifyRefusalSymbolClaims,
} from '../src/commands/stage-recovery.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { applyFailedRun, preserveFailedRun, snapshot, restore } from '../src/util/git.js';
import { saveConstraint } from '../src/memory/constraints.js';
import { tempFixtureRepo } from './helpers.js';

const mockRunAgentLoop = vi.hoisted(() => vi.fn<(opts: RunOptions) => Promise<RunResult>>());
const mockDiagnose = vi.hoisted(() => vi.fn());

vi.mock('../src/agent/loop.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runAgentLoop: mockRunAgentLoop,
}));
vi.mock('../src/agent/recovery.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  diagnoseStageFailure: mockDiagnose,
  transcriptExcerpt: async () => '',
}));
vi.mock('../src/openspec/cli.js', () => ({ openspecInit: async () => ({ ok: true, output: '' }) }));
vi.mock('../src/commands/check.js', () => ({ runCheck: async () => ({ ok: true }) }));

import { runCreate, STAGES } from '../src/commands/create.js';

const blocker: RefusalBlocker = {
  kind: 'constraint-conflict',
  constraint: 'protection.precharge_bypass',
  required: '≥ 16 A',
  found: 'G5Q-1A4 relay, 6 A',
};

function ok(over: Partial<RunResult> = {}): RunResult {
  return {
    outcome: 'success',
    exitPath: 'done',
    summary: 'mock',
    transcriptDir: '',
    filesTouched: [],
    commit: null,
    stats: { exitPath: 'done', turnsUsed: 3, maxTurns: 40, repairCyclesUsed: 0, maxRepairCycles: 5, tokensIn: 100, tokensOut: 20, perTurn: [], durationMs: 10 },
    cacheHits: 0,
    ...over,
  };
}
const exhausted = (over: Partial<RunResult> = {}): RunResult =>
  ok({ outcome: 'failure', exitPath: 'turn-budget-exhausted', summary: 'turn budget exhausted', stats: { ...ok().stats, exitPath: 'turn-budget-exhausted' }, ...over });
const providerError = (): RunResult => ok({ outcome: 'failure', exitPath: 'provider-error', summary: 'boom' });
const refused = (blockers: RefusalBlocker[], over: Partial<RunResult> = {}): RunResult =>
  ok({ outcome: 'refused', exitPath: 'refused', summary: 'cannot satisfy it', blockers, ...over });

async function writeStageDoc(repoRoot: string, request: string): Promise<void> {
  const docs = path.join(repoRoot, 'docs');
  await mkdir(docs, { recursive: true });
  if (request.includes('spec-seed')) await writeFile(path.join(docs, 'SPEC.md'), '# s\n\n## Budgets\n\n- sleep_current_uA: 25\n', 'utf8');
  else if (request.includes('architecture')) await writeFile(path.join(docs, 'SUBSYSTEMS.md'), '# s\n\n## Power\n\nLDO regulator.\n', 'utf8');
  else if (request.includes('part-selection'))
    await writeFile(
      path.join(docs, 'BOM.md'),
      '# b\n\n| Refdes | Value | Footprint | MPN | Rationale |\n|---|---|---|---|---|\n| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | bias |\n',
      'utf8',
    );
}

/** A run dir with a summary.md, so the pipeline's note has somewhere to go. */
async function runDir(repo: string, id: string): Promise<string> {
  const dir = path.join(repo, '.copperhead', 'runs', id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'summary.md'), '# Run summary\n', 'utf8');
  return dir;
}

let prevKey: string | undefined;
beforeEach(() => {
  mockRunAgentLoop.mockReset();
  mockDiagnose.mockReset();
  mockDiagnose.mockResolvedValue({ verdict: 'abort', reason: 'default: stop' });
  prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-dummy';
});
afterEach(() => {
  if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevKey;
});

async function seedRepo(repo: string, config: Record<string, unknown> = {}): Promise<string> {
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify(config), 'utf8');
  const briefPath = path.join(repo, 'brief.md');
  await writeFile(briefPath, '# tiny\n', 'utf8');
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-qm', 'seed'], { cwd: repo });
  return briefPath;
}

describe('attempt classification and escalation (design D2, D3)', () => {
  it('classifies a verified conflict, an unverified symbol refusal, a spent budget, and everything else', () => {
    expect(classifyAttempt(refused([blocker]))).toBe('constraint-conflict');
    expect(classifyAttempt({ ...refused([blocker]), contradictedSymbolClaims: 2 })).toBe('constraint-conflict');
    expect(classifyAttempt({ ...refused([]), contradictedSymbolClaims: 1 })).toBe('unverified-refusal');
    // A contradicted refusal near the turn budget is still an unverified-refusal, not a budget escalation.
    expect(
      classifyAttempt({
        ...refused([], { stats: { ...ok().stats, exitPath: 'refused', turnsUsed: 38, maxTurns: 40 } }),
        contradictedSymbolClaims: 1,
      }),
    ).toBe('unverified-refusal');
    expect(classifyAttempt(refused([]))).toBe('other'); // an unverified claim with no symbol contradiction is prose
    expect(classifyAttempt(exhausted())).toBe('turn-budget-exhausted');
    expect(classifyAttempt(providerError())).toBe('other');
    expect(classifyAttempt(ok())).toBe('other'); // a successful run with its contract unmet
  });

  it('a blocker-free refusal within the last fifth of its budget is exhaustion (AC-18.16, AC-18.8)', () => {
    const at = (turnsUsed: number, over: Partial<RunResult['stats']> = {}) => ({ ...ok().stats, exitPath: 'refused' as const, turnsUsed, ...over });
    expect(NEAR_BUDGET_FRACTION).toBe(0.8);
    expect(classifyAttempt(refused([], { stats: at(37) }))).toBe('turn-budget-exhausted'); // #446, attempt 2
    expect(classifyAttempt(refused([], { stats: at(32) }))).toBe('turn-budget-exhausted'); // ceil(0.8 × 40)
    expect(classifyAttempt(refused([], { stats: at(31) }))).toBe('other'); // turns to spare
    expect(classifyAttempt(refused([blocker], { stats: at(37) }))).toBe('constraint-conflict'); // a verified blocker wins
    expect(classifyAttempt(refused([], { stats: at(37, { budget: 60 }) }))).toBe('other'); // attended extension: 37 of 60
    expect(classifyAttempt(refused([], { stats: at(48, { budget: 60 }) }))).toBe('turn-budget-exhausted');
    expect(classifyAttempt(refused([], { stats: at(4, { maxTurns: 5 }) }))).toBe('turn-budget-exhausted'); // tiny budget: ceil(4)
    expect(classifyAttempt(refused([], { stats: at(0, { maxTurns: 0 }) }))).toBe('other'); // no budget, no rule
    expect(classifyAttempt({ outcome: 'refused', exitPath: 'refused', blockers: [] })).toBe('other'); // no stats
    expect(classifyAttempt(ok({ stats: at(40) }))).toBe('other'); // only a refusal is read this way
  });

  it('names the numbers only when the near-budget rule fired', () => {
    const at = (turnsUsed: number) => ({ ...ok().stats, exitPath: 'refused' as const, turnsUsed });
    const near = refused([], { stats: at(37) });
    expect(causeNote(near, classifyAttempt(near))).toBe('refused at turn 37 of 40');
    const spare = refused([], { stats: at(3) });
    expect(causeNote(spare, classifyAttempt(spare))).toBe('');
    expect(causeNote(exhausted(), 'turn-budget-exhausted')).toBe(''); // the loop ran out: no refusal to explain
    expect(causeNote(refused([blocker], { stats: at(37) }), 'constraint-conflict')).toBe('');
  });

  it('escalates 40 → 60 → 90 → 120 and holds at the 3× cap (AC-18.9)', () => {
    let b = 40;
    const seen = [b];
    for (let i = 0; i < 4; i++) {
      b = nextBudget(b, 40);
      seen.push(b);
    }
    expect(seen).toEqual([40, 60, 90, 120, 120]);
    expect(nextBudget(7, 7)).toBe(11); // rounded up
  });

  it('escalates from the budget the attempt really had when an attended extension raised it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo, { stageMaxTurns: { 'spec-seed': 40 } });
      let specAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('spec-seed') && ++specAttempts === 1) {
          return exhausted({ stats: { ...ok().stats, exitPath: 'turn-budget-exhausted', maxTurns: 40, budget: 60 } });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'more' });
      const lines: string[] = [];
      await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      const spec = mockRunAgentLoop.mock.calls.map(([o]) => o).filter((o) => o.request.includes('spec-seed'));
      expect(spec[1]!.maxTurns).toBe(90);
      expect(lines.join('\n')).toContain('retry with 90 turns (escalated from 60');
    } finally {
      await cleanup();
    }
  });

  it('the pipeline note in summary.md is written through the secret redactor', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-note-'));
    try {
      await writeFile(path.join(dir, 'summary.md'), '# Run summary\n', 'utf8');
      await appendSummaryNote(dir, ['action: stopped (supervisor: key was sk-abc123DEF_456)'], '## Decision needed\n\nfound token sk-zzz999');
      const text = await readFile(path.join(dir, 'summary.md'), 'utf8');
      expect(text).toContain('[REDACTED]');
      expect(text).not.toContain('sk-abc123');
      expect(text).not.toContain('sk-zzz999');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('knows which stages are docs-only', () => {
    expect(['spec-seed', 'architecture', 'part-selection'].every(isDocsOnlyStage)).toBe(true);
    expect(['schematic', 'layout-draft', 'outputs'].some(isDocsOnlyStage)).toBe(false);
  });

  it('renders the decision block with key, required, found, attempt, source and the two routes (design D4)', () => {
    const { terminal, markdown } = renderDecisionStop({
      stage: 'part-selection',
      attempt: 1,
      blockers: [blocker],
      registry: { 'protection.precharge_bypass': { min: 16, source: 'docs/SPEC.md', affects: [] } },
    });
    for (const text of [terminal, markdown]) {
      expect(text).toContain('protection.precharge_bypass: required ≥ 16 A; found G5Q-1A4 relay, 6 A');
      expect(text).toContain('attempt 1; recorded from docs/SPEC.md');
      expect(text).toContain('Revise the constraint where it is recorded (docs/SPEC.md)');
      expect(text).toContain('Name a compliant part in the brief or docs/SUBSYSTEMS.md');
      expect(text).toContain('Re-running `copperhead create` resumes at part-selection.');
      expect(text).not.toMatch(/\/home\/|\/tmp\//);
    }
    expect(markdown.startsWith('## Decision needed')).toBe(true);
  });

  it('the part-selection prompt tells the agent to refuse with blockers (task 4.3)', () => {
    const prompt = STAGES.find((s) => s.name === 'part-selection')!.prompt('# brief', 'docs/');
    expect(prompt).toContain('outcome "refuse"');
    expect(prompt).toContain('"kind": "constraint-conflict"');
    expect(prompt).toContain('stops for a human decision');
  });
});

describe('create retries by cause (AC-18.6 .. AC-18.10)', () => {
  it('a verified conflict stops the stage: no second attempt, no diagnosis, the block printed and written (AC-18.7)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await saveConstraint(repo, 'protection.precharge_bypass', { min: 16, source: 'docs/SPEC.md', affects: [] });
      await execa('git', ['add', '-A'], { cwd: repo });
      await execa('git', ['commit', '-qm', 'constraint'], { cwd: repo });
      const dir = await runDir(repo, 'ps-1');
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          return refused([blocker], { transcriptDir: dir });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual(['spec-seed', 'architecture']);
      expect(res.stop).toEqual({ stage: 'part-selection', cause: 'constraint-conflict', blockers: [blocker] });
      expect(partAttempts).toBe(1);
      expect(mockDiagnose).not.toHaveBeenCalled();

      const out = lines.join('\n');
      expect(out).toContain('attempt 1 ended: constraint-conflict');
      expect(out).toContain('Decision needed: part-selection cannot satisfy a recorded constraint.');
      expect(out).toContain('protection.precharge_bypass: required ≥ 16 A; found G5Q-1A4 relay, 6 A (attempt 1; recorded from docs/SPEC.md)');
      expect(out).toContain('resumes at part-selection');

      const summary = await readFile(path.join(dir, 'summary.md'), 'utf8');
      expect(summary).toContain('- cause: constraint-conflict');
      expect(summary).toContain('- action: stopped for a decision');
      expect(summary).toContain('## Decision needed');
    } finally {
      await cleanup();
    }
  });

  it('an unverified claim is "other": the supervisor is consulted and decides (AC-18.8)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) return refused([]); // the key was not registered: no verified blocker
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'claim unverified', guidance: 'look again' });
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      const partDiagnoses = mockDiagnose.mock.calls.filter(([, input]) => (input as { stageName: string }).stageName === 'part-selection');
      expect(partDiagnoses).toHaveLength(1);
      expect(partAttempts).toBe(2);
      expect(res.completed).toContain('part-selection');
      expect(lines.join('\n')).toContain('attempt 1 ended: other');
    } finally {
      await cleanup();
    }
  });

  it('a refusal at turn 37 of 40 with no blocker escalates like an exhaustion (AC-18.16)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo, { stageMaxTurns: { 'part-selection': 40 } });
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection') && ++partAttempts === 1) {
          const transcriptDir = await runDir(opts.repoRoot, 'near-budget');
          return refused([], { transcriptDir, stats: { ...ok().stats, exitPath: 'refused', turnsUsed: 37, maxTurns: 40 } });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'ran out of turns', guidance: 'continue the BOM' });
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      expect(res.completed).toContain('part-selection');
      expect(partAttempts).toBe(2);
      const partDiagnoses = mockDiagnose.mock.calls.filter(([, input]) => (input as { stageName: string }).stageName === 'part-selection');
      expect(partDiagnoses).toHaveLength(1); // still consulted for guidance
      const part = mockRunAgentLoop.mock.calls.map(([o]) => o).filter((o) => o.request.includes('part-selection'));
      expect(part.map((o) => o.maxTurns)).toEqual([40, 60]);
      const out = lines.join('\n');
      expect(out).toContain('attempt 1 ended: turn-budget-exhausted (refused at turn 37 of 40)');
      expect(out).toContain('retry with 60 turns (escalated from 40');
      const summary = await readFile(path.join(repo, '.copperhead', 'runs', 'near-budget', 'summary.md'), 'utf8');
      expect(summary).toContain('- cause: turn-budget-exhausted (refused at turn 37 of 40)');
      expect(summary).toContain('- action: retry with 60 turns');
    } finally {
      await cleanup();
    }
  });

  it('a spent budget retries with 1.5× the turns, capped at 3×, while other causes keep the budget (AC-18.9, AC-18.10)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo, { maxStageRetries: 3, stageMaxTurns: { 'spec-seed': 40 } });
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('spec-seed')) return exhausted();
        return ok();
      });
      mockDiagnose.mockResolvedValue({ verdict: 'retry', reason: 'needs more turns', guidance: 'keep going' });
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      expect(res.ok).toBe(false);
      const budgets = mockRunAgentLoop.mock.calls.map(([o]) => o.maxTurns);
      expect(budgets).toEqual([40, 60, 90, 120]);
      expect(mockDiagnose).toHaveBeenCalledTimes(3); // still consulted for guidance on every retry
      const out = lines.join('\n');
      expect(out).toContain('retry with 60 turns (escalated from 40');
      expect(out).toContain('running (attempt 2/4, 60 turns)');
      expect(out).toContain('exhausted 3 auto-retry(ies)');
    } finally {
      await cleanup();
    }
  });

  it('a provider error keeps the previous budget on retry (AC-18.10)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      let specAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('spec-seed') && ++specAttempts === 1) return providerError();
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'transient' });
      await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: () => {} });
      const spec = mockRunAgentLoop.mock.calls.map(([o]) => o).filter((o) => o.request.includes('spec-seed'));
      expect(spec).toHaveLength(2);
      expect(spec[1]!.maxTurns).toBe(spec[0]!.maxTurns);
    } finally {
      await cleanup();
    }
  });

  it('logs start, cause and action for every attempt, in that order (AC-18.6)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      const dir = await runDir(repo, 'ps-2');
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts <= 2) return exhausted({ transcriptDir: dir });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValue({ verdict: 'retry', reason: 'more turns', guidance: 'go' });
      const lines: string[] = [];
      await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      const idx = (needle: string): number => lines.findIndex((l) => l.includes(needle));
      const start = idx('running (attempt 2/3');
      const cause = lines.findIndex((l, i) => i > start && l.includes('attempt 2 ended: turn-budget-exhausted'));
      const action = lines.findIndex((l, i) => i > cause && l.includes('retry with 90 turns (escalated from 60'));
      expect(start).toBeGreaterThan(-1);
      expect(cause).toBeGreaterThan(start);
      expect(action).toBeGreaterThan(cause);
      const summary = await readFile(path.join(dir, 'summary.md'), 'utf8');
      expect(summary).toContain('- cause: turn-budget-exhausted');
      expect(summary).toContain('- action: retry with');
    } finally {
      await cleanup();
    }
  });
});

describe('applyFailedRun (task 4.1)', () => {
  it('applies a preserved run, names its files, and drops the entry', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const original = await readFile(sch, 'utf8');
      const snap = await snapshot(repo);
      await writeFile(sch, original.replace('KEY_DAH', 'KEY_EDITED'), 'utf8');
      await mkdir(path.join(repo, 'docs'), { recursive: true });
      await writeFile(path.join(repo, 'docs', 'BOM.md'), 'draft\n', 'utf8');
      expect(await preserveFailedRun(repo, 'r1')).toBeTruthy();
      await restore(repo, snap);
      expect(existsSync(path.join(repo, 'docs', 'BOM.md'))).toBe(false);

      const applied = await applyFailedRun(repo, 'r1');
      expect(applied.ok).toBe(true);
      // .gitignore rides along: preserveFailedRun appends `.history/` to it before stashing.
      expect(applied.files.filter((f) => f !== '.gitignore').sort()).toEqual(['docs/BOM.md', 'hardware/open-key.kicad_sch']);
      expect(await readFile(path.join(repo, 'docs', 'BOM.md'), 'utf8')).toBe('draft\n');
      expect(await readFile(sch, 'utf8')).toContain('KEY_EDITED');
      const { stdout } = await execa('git', ['stash', 'list'], { cwd: repo });
      expect(stdout).toBe('');
    } finally {
      await cleanup();
    }
  });

  it('a conflicting entry is kept and reported, and the tree is left as it was', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const original = await readFile(sch, 'utf8');
      const snap = await snapshot(repo);
      await writeFile(sch, original.replace('KEY_DAH', 'KEY_EDITED'), 'utf8');
      expect(await preserveFailedRun(repo, 'r2')).toBeTruthy();
      await restore(repo, snap);
      // Meanwhile the same line changed on the tree, and was committed.
      await writeFile(sch, original.replace('KEY_DAH', 'KEY_OTHER'), 'utf8');
      await execa('git', ['commit', '-qam', 'diverge'], { cwd: repo });

      const applied = await applyFailedRun(repo, 'r2');
      expect(applied.ok).toBe(false);
      if (!applied.ok) expect(applied.error).toMatch(/was taken on .* and HEAD is now/);
      expect(await readFile(sch, 'utf8')).toContain('KEY_OTHER');
      expect(await readFile(sch, 'utf8')).not.toContain('<<<<<<<');
      const { stdout } = await execa('git', ['stash', 'list'], { cwd: repo });
      expect(stdout).toContain('copperhead failed run r2');
    } finally {
      await cleanup();
    }
  });

  it('a later entry supersedes the earlier draft the rollback put back (third attempt)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const bom = path.join(repo, 'docs', 'BOM.md');
      await mkdir(path.join(repo, 'docs'), { recursive: true });
      // Attempt 1: draft 1, preserved and rolled back; attempt 2 starts from it.
      const snap1 = await snapshot(repo);
      await writeFile(bom, 'draft 1\n', 'utf8');
      await preserveFailedRun(repo, 'r1');
      await restore(repo, snap1);
      expect((await applyFailedRun(repo, 'r1')).ok).toBe(true);
      // Attempt 2: its snapshot holds draft 1 untracked; it writes draft 2, is preserved, rolled back to draft 1.
      const snap2 = await snapshot(repo);
      await writeFile(bom, 'draft 2\n', 'utf8');
      await preserveFailedRun(repo, 'r2');
      await restore(repo, snap2);
      expect(await readFile(bom, 'utf8')).toBe('draft 1\n');
      // Attempt 3 must get draft 2, not an add/add conflict.
      const applied = await applyFailedRun(repo, 'r2');
      expect(applied).toEqual({ ok: true, files: ['docs/BOM.md'] });
      expect(await readFile(bom, 'utf8')).toBe('draft 2\n');
      const { stdout } = await execa('git', ['stash', 'list'], { cwd: repo });
      expect(stdout).not.toContain('r2');
      const { stdout: staged } = await execa('git', ['diff', '--cached', '--name-only'], { cwd: repo });
      expect(staged).toBe(''); // the index is left as it was
    } finally {
      await cleanup();
    }
  });

  it('no entry for the run is not an error', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      expect(await applyFailedRun(repo, 'nope')).toEqual({ ok: true, files: [] });
    } finally {
      await cleanup();
    }
  });
});

describe('docs-only stages resume from the preserved draft (AC-18.11, AC-18.12)', () => {
  /** What the real loop does on a failed attempt: preserve the work, then roll back to its pre-run snapshot. */
  async function failLikeTheLoop(repo: string, runId: string, snap: Awaited<ReturnType<typeof snapshot>>): Promise<string> {
    await preserveFailedRun(repo, runId);
    await restore(repo, snap);
    return path.join(repo, '.copperhead', 'runs', runId);
  }

  it('part selection retries with the first attempt\'s BOM draft on the tree and named in the guidance', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await runDir(repo, 'ps-a1');
      let partAttempts = 0;
      let draftSeenOnRetry: string | null = null;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) {
            const snap = await snapshot(repo);
            await mkdir(path.join(repo, 'docs'), { recursive: true });
            await writeFile(path.join(repo, 'docs', 'BOM.md'), '# draft from attempt 1\n', 'utf8');
            const dir = await failLikeTheLoop(repo, 'ps-a1', snap);
            return exhausted({ transcriptDir: dir });
          }
          draftSeenOnRetry = await readFile(path.join(repo, 'docs', 'BOM.md'), 'utf8').catch(() => null);
          expect(opts.preTouched).toContain('docs/BOM.md'); // AC-18.14: the restored draft is the retry's own edit
          expect(opts.stagePrompt).toMatch(/Restored from the previous attempt: [^\n]*docs\/BOM\.md/);
          expect(opts.stagePrompt).not.toContain('docs/SPEC.md,'); // untouched earlier-stage docs are not "restored"
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'more turns', guidance: 'continue' });
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      expect(partAttempts).toBe(2);
      expect(draftSeenOnRetry).toBe('# draft from attempt 1\n');
      expect(res.completed).toContain('part-selection');
      expect(lines.join('\n')).toMatch(/restored the previous attempt's draft: [^\n]*docs\/BOM\.md/);
      const { stdout } = await execa('git', ['stash', 'list'], { cwd: repo });
      expect(stdout).not.toContain('ps-a1'); // applied and dropped
    } finally {
      await cleanup();
    }
  });

  it('a third attempt starts from the second attempt\'s draft, not the first', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await runDir(repo, 'ps-t1');
      await runDir(repo, 'ps-t2');
      let partAttempts = 0;
      const seen: string[] = [];
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          const bom = path.join(repo, 'docs', 'BOM.md');
          if (partAttempts <= 2) {
            const snap = await snapshot(repo);
            await mkdir(path.join(repo, 'docs'), { recursive: true });
            await writeFile(bom, `# draft from attempt ${partAttempts}\n`, 'utf8');
            const dir = await failLikeTheLoop(repo, `ps-t${partAttempts}`, snap);
            return exhausted({ transcriptDir: dir });
          }
          seen.push(await readFile(bom, 'utf8'));
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValue({ verdict: 'retry', reason: 'more turns', guidance: 'continue' });
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      expect(partAttempts).toBe(3);
      expect(seen).toEqual(['# draft from attempt 2\n']);
      expect(res.completed).toContain('part-selection');
      const out = lines.join('\n');
      expect(out).not.toContain('could not restore');
      expect(out.match(/restored the previous attempt's draft/g)).toHaveLength(2);
    } finally {
      await cleanup();
    }
  });

  it('a draft the second attempt left unchanged still counts as touched for the third (AC-18.14)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await runDir(repo, 'ps-u1');
      await runDir(repo, 'ps-u2');
      let partAttempts = 0;
      const touchedOnThird: string[] = [];
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) {
            const snap = await snapshot(repo);
            await mkdir(path.join(repo, 'docs'), { recursive: true });
            await writeFile(path.join(repo, 'docs', 'BOM.md'), '# draft from attempt 1\n', 'utf8');
            return exhausted({ transcriptDir: await failLikeTheLoop(repo, 'ps-u1', snap) });
          }
          if (partAttempts === 2) {
            // Touches nothing: the inherited BOM is byte-identical in its stash entry.
            const snap = await snapshot(repo);
            return exhausted({ transcriptDir: await failLikeTheLoop(repo, 'ps-u2', snap) });
          }
          touchedOnThird.push(...(opts.preTouched ?? []));
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValue({ verdict: 'retry', reason: 'more turns', guidance: 'continue' });
      await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: () => {} });
      expect(partAttempts).toBe(3);
      expect(touchedOnThird).toContain('docs/BOM.md');
    } finally {
      await cleanup();
    }
  });

  it('a stop after a restored draft puts the tree back, keeps the draft stashed, and a re-run runs the stage again (AC-18.15)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await runDir(repo, 'ps-s1');
      await runDir(repo, 'ps-s2');
      const bom = path.join(repo, 'docs', 'BOM.md');
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) {
            const snap = await snapshot(repo);
            await mkdir(path.join(repo, 'docs'), { recursive: true });
            // A draft that would pass isComplete on its own: a real MPN and an installed footprint.
            await writeStageDoc(opts.repoRoot, opts.request);
            return exhausted({ transcriptDir: await failLikeTheLoop(repo, 'ps-s1', snap) });
          }
          if (partAttempts === 2) {
            const snap = await snapshot(repo); // holds the restored draft
            return providerError().transcriptDir === '' ? { ...providerError(), transcriptDir: await failLikeTheLoop(repo, 'ps-s2', snap) } : providerError();
          }
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'more turns', guidance: 'continue' });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'abort', reason: 'stop here' });
      const lines: string[] = [];
      const first = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => lines.push(s) });
      expect(first.ok).toBe(false);
      expect(partAttempts).toBe(2);
      expect(existsSync(bom)).toBe(false); // back to the pre-stage tree
      expect(existsSync(path.join(repo, 'docs', 'SUBSYSTEMS.md'))).toBe(true); // earlier stages' work untouched
      const { stdout } = await execa('git', ['stash', 'list'], { cwd: repo });
      expect(stdout).toContain('copperhead failed run ps-s2');
      expect(lines.join('\n')).toContain('tree put back to its pre-stage state');

      // The re-run runs part selection again instead of committing the draft as already complete.
      const before = mockRunAgentLoop.mock.calls.length;
      const again: string[] = [];
      const second = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: (s) => again.push(s) });
      const partRuns = mockRunAgentLoop.mock.calls.slice(before).filter(([o]) => o.request.includes('part-selection'));
      expect(partRuns).toHaveLength(1);
      expect(again.join('\n')).not.toMatch(/part-selection.*already complete/);
      expect(second.completed).toContain('part-selection');
    } finally {
      await cleanup();
    }
  });

  it('a KiCad stage retry starts from the pre-stage tree, with the failed work only in the stash (AC-18.12)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await runDir(repo, 'sch-a1');
      let schAttempts = 0;
      let noteOnRetry = true;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('schematic')) {
          schAttempts++;
          if (schAttempts === 1) {
            const snap = await snapshot(repo);
            await writeFile(path.join(repo, 'docs', 'NOTE.md'), 'from the failed schematic attempt\n', 'utf8');
            const dir = await failLikeTheLoop(repo, 'sch-a1', snap);
            return exhausted({ transcriptDir: dir });
          }
          noteOnRetry = existsSync(path.join(repo, 'docs', 'NOTE.md'));
          return providerError();
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'retry', reason: 'more turns', guidance: 'continue' });
      const res = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: () => {} });
      expect(res.ok).toBe(false);
      expect(schAttempts).toBe(2);
      expect(noteOnRetry).toBe(false);
      const { stdout } = await execa('git', ['stash', 'list'], { cwd: repo });
      expect(stdout).toContain('copperhead failed run sch-a1');
    } finally {
      await cleanup();
    }
  });
});

const testSym = (name: string): string =>
  `  (symbol "${name}" (pin_names (offset 0))
    (symbol "${name}_1_1"
      (pin passive line (at 0 0 0) (length 1.27) (name "~") (number "1"))
    )
  )`;
const testLib = (...names: string[]): string =>
  `(kicad_symbol_lib (version 20251024) (generator test)\n${names.map(testSym).join('\n')}\n)`;

describe('symbol-availability verification in stage recovery (#197)', () => {
  let symDir: string;
  let fpDir: string;

  beforeAll(async () => {
    symDir = await mkdtemp(path.join(tmpdir(), 'copperhead-stage-syms-'));
    await writeFile(path.join(symDir, 'Audio.kicad_sym'), testLib('TLV320AIC23BPW', 'TLV320AIC3100'), 'utf8');
    await writeFile(path.join(symDir, 'Isolator.kicad_sym'), testLib('TLP127', 'TLP130', 'TLP131'), 'utf8');
    await writeFile(path.join(symDir, 'Device.kicad_sym'), testLib('R', 'C'), 'utf8');
    await writeFile(path.join(symDir, 'CopperMCU.kicad_sym'), testLib('MCU8'), 'utf8');

    fpDir = await mkdtemp(path.join(tmpdir(), 'copperhead-stage-fps-'));
    await mkdir(path.join(fpDir, 'Resistor_SMD.pretty'), { recursive: true });
    await writeFile(
      path.join(fpDir, 'Resistor_SMD.pretty', 'R_0603_1608Metric.kicad_mod'),
      '(footprint "R_0603_1608Metric"\n  (pad "1" smd rect (at -0.8 0) (size 0.8 0.95) (layers "F.Cu"))\n  (pad "2" smd rect (at 0.8 0) (size 0.8 0.95) (layers "F.Cu"))\n)\n',
      'utf8',
    );
  });

  afterAll(async () => {
    await rm(symDir, { recursive: true, force: true }).catch(() => {});
    await rm(fpDir, { recursive: true, force: true }).catch(() => {});
  });

  beforeEach(() => {
    vi.stubEnv('KICAD_FOOTPRINT_DIR', fpDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('verifyRefusalSymbolClaims demotes only newly recorded symbol blockers and never demotes pre-existing or electrical-deficiency blockers', async () => {
    const fakeLookup: SymbolLookup = {
      installedLibraries: async () =>
        new Map([
          ['Audio', 'mem://Audio'],
          ['CopperMCU', 'mem://CopperMCU'],
          ['CopperAmp', 'mem://CopperAmp'],
          ['Device', 'mem://Device'],
          ['Regulator_Linear', 'mem://Regulator_Linear'],
        ]),
      resolveSymbol: async (id) =>
        ['Audio:TLV320AIC23BPW', 'CopperMCU:MCU8', 'CopperAmp:OpAmp', 'Device:R', 'Regulator_Linear:AP2112K-3.3'].includes(id)
          ? { status: 'ok', pins: [{ number: '1', name: 'VDD', type: 'power_in' }], units: 1 }
          : { status: 'no-library' },
      librarySymbols: async (lib) =>
        lib === 'Audio'
          ? { lib: 'Audio', symbols: ['TLV320AIC23BPW'] }
          : lib === 'CopperMCU'
            ? { lib: 'CopperMCU', symbols: ['MCU8'] }
            : lib === 'CopperAmp'
              ? { lib: 'CopperAmp', symbols: ['OpAmp'] }
              : lib === 'Device'
                ? { lib: 'Device', symbols: ['R', 'R_Small_Derived'] }
                : lib === 'Regulator_Linear'
                  ? { lib: 'Regulator_Linear', symbols: ['AP2112K-3.3'] }
                  : null,
      searchSymbols: async (q) =>
        q === 'R_Small_Derived'
          ? ['Device:R_Small_Derived']
          : q === 'TLV320AIC23BPW'
            ? ['Audio:TLV320AIC23BPW']
            : [],
    };
    const symbolBlocker: RefusalBlocker = {
      kind: 'constraint-conflict',
      constraint: 'env.audio_codec',
      required: 'Audio:TLV320AIC23BPW',
      found: 'Audio:TLV320AIC23BPW does not exist on this machine',
    };
    const deficiencyBlockers: RefusalBlocker[] = [
      {
        kind: 'constraint-conflict',
        constraint: 'mcu.gpio_count',
        required: '>= 24 GPIO',
        found: 'CopperMCU:MCU8 lacks the 24 GPIO required',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'mcu.uart_count',
        required: '>= 4 UARTs',
        found: 'CopperMCU:MCU8 is missing two of the required UARTs',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'mcu.channels',
        required: '24 channels',
        found: 'CopperMCU:MCU8 without the 24 channels required',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'amp.vcc_max',
        required: '>= 36 V',
        found: 'CopperAmp:OpAmp unavailable in a 36 V rating',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'power.sleep_current_uA',
        required: '<= 25 uA',
        found: 'Regulator_Linear:AP2112K-3.3 quiescent current 55 uA is not supported by the budget',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'power.sleep',
        required: '<= 10 uA',
        found: 'there is no CopperMCU:MCU8 variant under 10 uA',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'passive.tolerance',
        required: '<= 0.1%',
        found: 'Device:R does not exist in a 0.1% tolerance variant',
      },
      {
        kind: 'constraint-conflict',
        constraint: 'opto.replacement',
        required: 'TLP9999QQ',
        found: 'There is no symbol for TLP9999QQ to replace R_Small_Derived',
      },
    ];
    const checked = await verifyRefusalSymbolClaims({
      summary: 'cannot satisfy precharge current, MCU/amp/sleep electrical specs, or audio codec symbol',
      blockers: [blocker, ...deficiencyBlockers, symbolBlocker],
      preExistingConstraintKeys: new Set(['protection.precharge_bypass']),
      recordedConstraints: [
        ...deficiencyBlockers.map((b) => ({ key: b.constraint, text: b.found })),
        { key: 'env.audio_codec', text: 'VERIFIED ABSENT: Audio:TLV320AIC23BPW does not exist on this machine' },
      ],
      verifyOpts: { lookup: fakeLookup },
    });
    expect(checked.verifiedBlockers).toEqual([blocker, ...deficiencyBlockers]);
    expect(checked.disprovedBlockers).toEqual([symbolBlocker]);
    expect(checked.disprovedConstraintKeys).toEqual(['env.audio_codec']);
    expect(checked.contradictions).toHaveLength(1);

    // Even if a pre-existing constraint is cited with absence wording, it is user/spec truth and is never demoted.
    const preExistingWithAbsence = await verifyRefusalSymbolClaims({
      summary: 'Audio:TLV320AIC23BPW does not exist',
      blockers: [symbolBlocker],
      preExistingConstraintKeys: new Set(['env.audio_codec']),
      recordedConstraints: [
        { key: 'env.audio_codec', text: 'VERIFIED ABSENT: Audio:TLV320AIC23BPW does not exist' },
      ],
      verifyOpts: { lookup: fakeLookup },
    });
    expect(preExistingWithAbsence.verifiedBlockers).toEqual([symbolBlocker]);
    expect(preExistingWithAbsence.disprovedBlockers).toEqual([]);
    expect(preExistingWithAbsence.disprovedConstraintKeys).toEqual([]);
  });

  it('overrides a supervisor abort when a refusal claims a resolving lib_id is missing, keeping the turn budget', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo, { stageMaxTurns: { 'part-selection': 40 } });
      const dir = await runDir(repo, 'ps-sym-1');
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) {
            return refused([], {
              transcriptDir: dir,
              summary: 'VERIFIED ABSENT: Audio:TLV320AIC23BPW does not exist on this machine.',
            });
          }
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({
        verdict: 'abort',
        reason: 'an environmental gap no retry can fix',
      });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(partAttempts).toBe(2);
      expect(res.completed).toContain('part-selection');
      const partCalls = mockRunAgentLoop.mock.calls.map(([o]) => o).filter((o) => o.request.includes('part-selection'));
      expect(partCalls.map((o) => o.maxTurns)).toEqual([40, 40]);
      expect(partCalls[1]!.stagePrompt).toContain('Audio:TLV320AIC23BPW resolves on this machine');

      const out = lines.join('\n');
      expect(out).toContain('attempt 1 ended: unverified-refusal');
      expect(out).toContain('overriding supervisor abort');

      const summary = await readFile(path.join(dir, 'summary.md'), 'utf8');
      expect(summary).toContain('- cause: unverified-refusal');
      expect(summary).toContain('overrode supervisor abort on unverified symbol-availability claim');
    } finally {
      await cleanup();
    }
  });

  it('reproduces #197 in schematic stage: truncated lib_ids and fabricated missing-library record_constraint override abort with candidates', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      const dir1 = await runDir(repo, 'sch-197-a1');
      await writeFile(
        path.join(dir1, 'transcript.jsonl'),
        JSON.stringify({
          type: 'tool',
          data: {
            name: 'record_constraint',
            args: {
              key: 'env.reduced_symbol_library',
              value: 'VERIFIED ABSENT: the Audio and Isolator libraries are entirely missing; Audio:TLV320 and Isolator:TLP do not exist',
              source: 'docs/SUBSYSTEMS.md',
              affects: [],
            },
          },
        }) + '\n',
        'utf8',
      );

      let schAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('schematic')) {
          schAttempts++;
          if (schAttempts === 1) {
            return refused([], {
              transcriptDir: dir1,
              summary: 'Refusing stage 4 per env.reduced_symbol_library: reduced symbol set on this machine.',
            });
          }
          return providerError(); // stop after verifying attempt 2 ran with the contradiction injected
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      // Attempt 1 supervisor believes the fabricated constraint and says abort; attempt 2 aborts on providerError.
      mockDiagnose.mockResolvedValueOnce({
        verdict: 'abort',
        reason: 'Audio and Isolator symbol libraries are missing on this host',
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'abort', reason: 'provider error' });

      const lines: string[] = [];
      await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(schAttempts).toBe(2);
      const schCalls = mockRunAgentLoop.mock.calls.map(([o]) => o).filter((o) => o.request.includes('schematic'));
      expect(schCalls[1]!.stagePrompt).toContain('Audio:TLV320AIC23BPW');
      expect(schCalls[1]!.stagePrompt).toContain('Isolator:TLP127');
      expect(schCalls[1]!.stagePrompt).toContain('env.reduced_symbol_library');
      expect(lines.join('\n')).toContain('attempt 1 ended: unverified-refusal');
    } finally {
      await cleanup();
    }
  });

  it('rejects a supervisor abort on a non-refusal attempt when the supervisor itself cites a false symbol-availability blocker', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) return ok(); // contract unmet (no BOM written yet), not a refusal
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({
        verdict: 'abort',
        reason: 'Audio:TLV320AIC23BPW is not installed on this machine',
      });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(partAttempts).toBe(2);
      expect(res.completed).toContain('part-selection');
      const partCalls = mockRunAgentLoop.mock.calls.map(([o]) => o).filter((o) => o.request.includes('part-selection'));
      expect(partCalls[1]!.stagePrompt).toContain('Audio:TLV320AIC23BPW resolves on this machine');
      expect(lines.join('\n')).toContain('overriding supervisor abort');
    } finally {
      await cleanup();
    }
  });

  it('demotes an in-attempt fabricated symbol-absence constraint-conflict blocker instead of stopping', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      const dir1 = await runDir(repo, 'ps-fab-1');
      await writeFile(
        path.join(dir1, 'transcript.jsonl'),
        JSON.stringify({
          type: 'tool',
          data: {
            name: 'record_constraint',
            args: {
              key: 'env.audio_lib',
              value: 'VERIFIED ABSENT: the Audio library is missing on this machine',
              source: 'docs/SUBSYSTEMS.md',
              affects: [],
            },
          },
        }) + '\n',
        'utf8',
      );

      const falseBlocker: RefusalBlocker = {
        kind: 'constraint-conflict',
        constraint: 'env.audio_lib',
        required: 'Audio symbol library',
        found: 'the Audio library is missing on this machine',
      };
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          if (partAttempts === 1) {
            return refused([falseBlocker], { transcriptDir: dir1, summary: 'Audio library is missing' });
          }
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({ verdict: 'abort', reason: 'missing Audio library' });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(partAttempts).toBe(2);
      expect(res.stop).toBeUndefined();
      expect(res.completed).toContain('part-selection');
      expect(lines.join('\n')).toContain('ignored 1 blocker(s) contradicted by installed symbol libraries: env.audio_lib');
    } finally {
      await cleanup();
    }
  });

  it('stops on a genuine electrical constraint-conflict while dropping a co-listed in-attempt fabricated symbol blocker (AC-18.19)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      await saveConstraint(repo, 'protection.precharge_bypass', { min: 16, source: 'docs/SPEC.md', affects: [] });
      await saveConstraint(repo, 'power.sleep_current_uA', {
        max: 25,
        value: 'high leakage is not supported',
        source: 'docs/SPEC.md',
        affects: [],
      });
      await execa('git', ['add', '-A'], { cwd: repo });
      await execa('git', ['commit', '-qm', 'register pre-existing constraints'], { cwd: repo });

      const dir1 = await runDir(repo, 'ps-mixed-1');
      await writeFile(
        path.join(dir1, 'transcript.jsonl'),
        JSON.stringify({
          type: 'tool',
          data: {
            name: 'record_constraint',
            args: {
              key: 'env.audio_lib',
              value: 'VERIFIED ABSENT: the Audio library is missing on this machine',
              source: 'docs/SUBSYSTEMS.md',
              affects: [],
            },
          },
        }) + '\n',
        'utf8',
      );

      const sleepBlocker: RefusalBlocker = {
        kind: 'constraint-conflict',
        constraint: 'power.sleep_current_uA',
        required: '<= 25 uA',
        found: 'Audio:TLV320AIC23BPW quiescent current 55 uA is not supported by the budget',
      };
      const falseBlocker: RefusalBlocker = {
        kind: 'constraint-conflict',
        constraint: 'env.audio_lib',
        required: 'Audio symbol library',
        found: 'the Audio library is missing on this machine',
      };
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          return refused([blocker, sleepBlocker, falseBlocker], {
            transcriptDir: dir1,
            summary: 'precharge relay too small, codec exceeds sleep budget, and Audio library missing',
          });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(res.ok).toBe(false);
      expect(partAttempts).toBe(1);
      expect(mockDiagnose).not.toHaveBeenCalled();
      expect(res.stop).toEqual({
        stage: 'part-selection',
        cause: 'constraint-conflict',
        blockers: [blocker, sleepBlocker],
      });
      const out = lines.join('\n');
      expect(out).toContain('protection.precharge_bypass: required ≥ 16 A');
      expect(out).toContain('power.sleep_current_uA: required <= 25 uA');
      expect(out).not.toContain('env.audio_lib: required');
    } finally {
      await cleanup();
    }
  });

  it('preserves an in-attempt recorded constraint-conflict blocker when "there is no <Lib:Name> variant ..." states an electrical gap', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      const dir1 = await runDir(repo, 'ps-variant-1');
      await writeFile(
        path.join(dir1, 'transcript.jsonl'),
        JSON.stringify({
          type: 'tool',
          data: {
            name: 'record_constraint',
            args: {
              key: 'power.sleep',
              value: '<= 10 uA deep-sleep draw',
              source: 'docs/SPEC.md',
              affects: [],
            },
          },
        }) + '\n',
        'utf8',
      );

      const variantBlocker: RefusalBlocker = {
        kind: 'constraint-conflict',
        constraint: 'power.sleep',
        required: '<= 10 uA',
        found: 'there is no CopperMCU:MCU8 variant under 10 uA',
      };
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          return refused([variantBlocker], {
            transcriptDir: dir1,
            summary: 'Found no CopperMCU:MCU8 variant under 10 uA.',
          });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(res.ok).toBe(false);
      expect(partAttempts).toBe(1);
      expect(mockDiagnose).not.toHaveBeenCalled();
      expect(res.stop).toEqual({
        stage: 'part-selection',
        cause: 'constraint-conflict',
        blockers: [variantBlocker],
      });
      const out = lines.join('\n');
      expect(out).toContain('attempt 1 ended: constraint-conflict');
      expect(out).toContain('power.sleep: required <= 10 uA; found there is no CopperMCU:MCU8 variant under 10 uA');
      expect(out).not.toContain('unverified-refusal');
    } finally {
      await cleanup();
    }
  });

  it('does not override a supervisor abort whose reason cites an installed lib_id failing an electrical budget', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          return refused([], {
            summary: 'Audio:TLV320AIC23BPW lacks the 24 GPIO required and exceeds the 25 uA sleep budget.',
          });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({
        verdict: 'abort',
        reason: 'Audio:TLV320AIC23BPW is not supported by the sleep budget and a human must pick a part',
      });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(res.ok).toBe(false);
      expect(partAttempts).toBe(1);
      expect(lines.join('\n')).toContain('attempt 1 ended: other');
      expect(lines.join('\n')).toContain('recovery supervisor recommends stopping for a human.');
      expect(lines.join('\n')).not.toContain('overriding supervisor abort');
    } finally {
      await cleanup();
    }
  });

  it('honors supervisor abort on a genuine environmental gap where cited lib_ids and libraries truly do not exist', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo);
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          return refused([], {
            summary: 'Optoisolator:TLP9999QQ is not installed and the Proprietary_Codec library does not exist.',
          });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValueOnce({
        verdict: 'abort',
        reason: 'Optoisolator:TLP9999QQ and Proprietary_Codec library are not installed',
      });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(res.ok).toBe(false);
      expect(partAttempts).toBe(1);
      expect(lines.join('\n')).toContain('attempt 1 ended: other');
      expect(lines.join('\n')).toContain('recovery supervisor recommends stopping for a human.');
    } finally {
      await cleanup();
    }
  });

  it('stops when maxStageRetries is exhausted even if the refusal repeats a contradicted symbol-availability claim', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const briefPath = await seedRepo(repo, { maxStageRetries: 1 });
      let partAttempts = 0;
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('part-selection')) {
          partAttempts++;
          return refused([], { summary: 'Audio:TLV320AIC23BPW does not exist on this machine.' });
        }
        await writeStageDoc(opts.repoRoot, opts.request);
        return ok();
      });
      mockDiagnose.mockResolvedValue({ verdict: 'abort', reason: 'missing Audio symbol' });

      const lines: string[] = [];
      const res = await runCreate({
        repoRoot: repo,
        briefPath,
        model: 'gpt-5',
        symbolDirs: [symDir],
        log: (s) => lines.push(s),
      });

      expect(res.ok).toBe(false);
      expect(partAttempts).toBe(2); // 1 initial attempt + 1 retry
      expect(mockDiagnose).toHaveBeenCalledTimes(1);
      expect(lines.join('\n')).toContain('exhausted 1 auto-retry(ies). Stopping for a human.');
    } finally {
      await cleanup();
    }
  });
});
