import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { runInit } from '../src/memory/scaffold.js';
import { loadConfig } from '../src/config.js';
import { dispatchTool, dispatchToolResult, type RunContext } from '../src/agent/tools.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import { Transcript } from '../src/agent/transcript.js';
import { tempFixtureRepo } from './helpers.js';
import { validateJsonSchema } from '../src/agent/providers/codex.js';

async function makeCtx(repo: string): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'test-run',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: false,
    changeId: null,
    proposalValidated: false,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    lastLegibility: null,
    lastScore: null,
    repairCycles: 0,
    finishRequest: null,
  };
}

// Observed 2026-12-05 on `copperhead create` (stage spec-seed, Gemini via an
// openai-compat endpoint): the model sent `what_changes` and `tasks` as arrays
// of strings, every call was rejected with `missing required string arg
// "what_changes"`, and the stage burned 23 turns re-sending the same array
// before the turn budget ran out. A bullet list is a list: accept it.
describe('propose_change markdown args', () => {
  it('accepts array args and writes them as lines', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const out = await dispatchTool(ctx, 'propose_change', {
        id: 'spec-seed-usb-c-breakout',
        why: 'Initializes the spec from the brief.',
        what_changes: ['Create docs/SPEC.md', 'Record the budgets'],
        tasks: ['Write docs/SPEC.md', 'Record all constraints'],
      });
      expect(out).toContain('proposal written');
      expect(ctx.changeId).toBe('spec-seed-usb-c-breakout');
      const proposal = await readFile(
        path.join(repo, 'openspec', 'changes', 'spec-seed-usb-c-breakout', 'proposal.md'),
        'utf8',
      );
      expect(proposal).toContain('Create docs/SPEC.md\nRecord the budgets');
      const tasks = await readFile(path.join(repo, 'openspec', 'changes', 'spec-seed-usb-c-breakout', 'tasks.md'), 'utf8');
      expect(tasks).toContain('Write docs/SPEC.md\nRecord all constraints');
    } finally {
      await cleanup();
    }
  });

  it('still accepts plain string args', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const out = await dispatchTool(ctx, 'propose_change', {
        id: 'plain',
        why: 'w',
        what_changes: '- x',
        tasks: '- [ ] t',
      });
      expect(out).toContain('proposal written');
    } finally {
      await cleanup();
    }
  });

  it('rejects an empty array with an actionable message, not a bare type error', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      const ctx = await makeCtx(repo);
      const res = await dispatchToolResult(ctx, 'propose_change', {
        id: 'empty',
        why: 'w',
        what_changes: [],
        tasks: '- [ ] t',
      });
      expect(res.error?.kind).toBe('exception');
      expect(res.error?.message).toContain('what_changes');
      expect(res.error?.message).toContain('empty array');
    } finally {
      await cleanup();
    }
  });
});

describe('Codex schema validator anyOf (propose_change args)', () => {
  const md = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } as const;
  const schema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      why: { type: 'string' },
      what_changes: md,
      tasks: md,
    },
    required: ['id', 'why', 'what_changes', 'tasks'],
  };

  it('accepts string args through the Codex validator', () => {
    expect(
      validateJsonSchema(
        { id: 'x', why: 'w', what_changes: '- a\n- b', tasks: '- [ ] t' },
        schema,
      ),
    ).toBeNull();
  });

  it('accepts array-of-strings args through the Codex validator', () => {
    expect(
      validateJsonSchema(
        { id: 'x', why: 'w', what_changes: ['- a', '- b'], tasks: ['- [ ] t'] },
        schema,
      ),
    ).toBeNull();
  });

  it('rejects non-string array items and non-string scalars', () => {
    expect(validateJsonSchema({ id: 'x', why: 'w', what_changes: [1], tasks: ['t'] }, schema)).toContain(
      'must match one of the allowed schemas',
    );
    expect(validateJsonSchema({ id: 'x', why: 'w', what_changes: 42, tasks: ['t'] }, schema)).toContain(
      'must match one of the allowed schemas',
    );
  });
});
