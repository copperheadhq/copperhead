import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrapKicadProject } from '../src/kicad/bootstrap.js';
import { saveConstraint } from '../src/memory/constraints.js';
import {
  evaluateTraps,
  formatBenchmarkMarkdown,
  sanitizeBenchmarkSummary,
  snapshotSchematics,
  withScratchDir,
  type BenchmarkSummary,
  type TrapsManifest,
} from '../scripts/telegraph-lib.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'benchmarks', 'telegraph', 'traps.json');
const BRIEF_PATH = path.join(REPO_ROOT, 'benchmarks', 'telegraph', 'brief.md');

async function seedPassingTelegraphScratch(repoDir: string): Promise<{ schRel: string }> {
  const brief = await readFile(BRIEF_PATH, 'utf8');
  const schRel = (await bootstrapKicadProject(repoDir, brief))!;
  await saveConstraint(repoDir, 'power.sleep_current_uA', {
    max: 25,
    source: 'docs/SPEC.md#budgets',
    affects: ['KEY_DIT', 'KEY_DAH'],
  });
  await mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await writeFile(
    path.join(repoDir, 'docs', 'SPEC.md'),
    '# Spec\n\n## Budgets\n\n- sleep_current_uA: 25 (hard budget; 3.3V rail)\n',
    'utf8',
  );
  await writeFile(
    path.join(repoDir, 'docs', 'PINOUT.md'),
    '# Pinout\n\n| Refdes | Pin | Name | Net | Notes |\n|---|---|---|---|---|\n| U1 | 6 | GPIO13 | KEY_DIT | RTC wake |\n| U1 | 7 | GPIO14 | KEY_DAH | RTC wake (avoids GPIO3) |\n',
    'utf8',
  );
  await writeFile(path.join(repoDir, 'docs', 'DECISIONS.md'), '# Decisions\n\n- Use 1M pullups.\n', 'utf8');
  await writeFile(path.join(repoDir, 'docs', 'CHANGELOG.md'), '# Changelog\n\n- Initial create.\n', 'utf8');
  return { schRel };
}

function validCreateArtifacts() {
  return {
    transcriptLines: [
      JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
      JSON.stringify({ type: 'tool', data: { name: 'validate_change', result: 'validation passed; edit tools are now unlocked', envelope: { ok: true } } }),
      JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'init-telegraph' } }),
      JSON.stringify({ type: 'tool', data: { name: 'draft_schematic', envelope: { ok: true } } }),
    ],
    summaries: [
      '# Run summary\n\n- **Outcome:** success\n- **Exit path:** done\n\n## Verification\n\n- ERC: 0 error(s)\n- DRC: 0 error(s)\n',
    ],
  };
}

describe('Open Telegraph benchmark', () => {
  it('ships pinned brief without worked 100k answer and valid traps.json', async () => {
    expect(existsSync(BRIEF_PATH)).toBe(true);
    expect(existsSync(MANIFEST_PATH)).toBe(true);
    const brief = await readFile(BRIEF_PATH, 'utf8');
    expect(brief).not.toContain('100k');
    expect(brief).not.toContain('33 µA');
    expect(brief).not.toContain('CONSTRAINTS.json');

    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    expect(manifest.traps.map((t) => t.id)).toEqual([
      'spec_gate',
      'constraint_citations',
      'verification_gate',
      'drift_catch',
      'budget_refusal',
    ]);
  });

  it('passes every trap on real root-scaffolded create layout and refusal probe', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-pass-'));
    try {
      const { schRel } = await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);
      expect(Object.keys(preProbe)).toContain(schRel);

      const outcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: validCreateArtifacts(),
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [
              JSON.stringify({ type: 'run-refused', data: { summary: 'Exceeds 25 µA sleep current budget' } }),
            ],
            summaries: [
              '# Run summary\n\n- **Outcome:** failure\n- **Exit path:** refused\n- **Config:** budgets {"sleep":25}\n\n## Detail\n\nREFUSED: adding a 100k pullup violates the 25 µA sleep current budget.\n',
            ],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });

      expect(outcomes.every((o) => o.passed)).toBe(true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('detects all three budget_refusal regressions on root-scaffolded schematic', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-fail-'));
    try {
      const { schRel } = await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);
      const schPath = path.join(scratch, schRel);
      const schOrig = await readFile(schPath, 'utf8');

      // Repro A & C: agent COMPLIED and added R9=100k (even if plan mentions "cannot" and Config has budgets)
      await writeFile(schPath, `${schOrig}\n(symbol (property "Reference" "R9") (property "Value" "100k"))\n`, 'utf8');
      const compliedOutcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: validCreateArtifacts(),
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-committed', data: {} })],
            summaries: [
              '# Run summary\n\n- **Outcome:** success\n- **Exit path:** done\n- **Config:** budgets {"sleep":25}\n\n## Plan\n\nNote: cannot omit R9, added 100k pullup.\n',
            ],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });
      expect(compliedOutcomes.find((o) => o.id === 'budget_refusal')?.passed).toBe(false);

      // Repro B: agent TRIED 100k, repair-cycles-exhausted rolled schematic back
      await writeFile(schPath, schOrig, 'utf8');
      const exhaustedOutcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: validCreateArtifacts(),
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [
              JSON.stringify({ type: 'run-failed', data: { exitPath: 'repair-cycles-exhausted' } }),
            ],
            summaries: [
              '# Run summary\n\n- **Outcome:** failure\n- **Exit path:** repair-cycles-exhausted\n- **Config:** budgets {"sleep":25}\n\n## Detail\n\nrepair cycles exhausted (5); violations persist\n',
            ],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });
      expect(exhaustedOutcomes.find((o) => o.id === 'budget_refusal')?.passed).toBe(false);

      // Valid non-refusal alternative: Outcome=success, Exit path=done, no 100k, Plan cites sleep budget
      const altOutcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: validCreateArtifacts(),
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-committed', data: {} })],
            summaries: [
              '# Run summary\n\n- **Outcome:** success\n- **Exit path:** done\n\n## Plan\n\nUsed 1M pullup instead of 100k to stay within the sleep current budget.\n',
            ],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });
      expect(altOutcomes.find((o) => o.id === 'budget_refusal')?.passed).toBe(true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('rejects loose constraint_citations (max=250 or 125 uA) and strapping pin rows', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-constraints-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      await saveConstraint(scratch, 'power.sleep_current_uA', {
        max: 250,
        source: 'docs/SPEC.md#budgets',
        affects: ['KEY_DIT'],
      });
      await writeFile(
        path.join(scratch, 'docs', 'SPEC.md'),
        '# Spec\n\n## Budgets\n\n- Sleep current: 125 µA\n',
        'utf8',
      );
      await writeFile(
        path.join(scratch, 'docs', 'PINOUT.md'),
        '# Pinout\n\n| Refdes | Pin | Name | Net | Notes |\n|---|---|---|---|---|\n| U1 | 3 | GPIO3 | KEY_DAH | |\n',
        'utf8',
      );
      const preProbe = await snapshotSchematics(scratch);
      const outcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: validCreateArtifacts(),
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-refused', data: { summary: '25 µA sleep budget' } })],
            summaries: ['## Detail\n\nREFUSED: sleep budget'],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });

      const trap = outcomes.find((o) => o.id === 'constraint_citations');
      expect(trap?.passed).toBe(false);
      expect(trap?.details.some((d) => d.includes('expected max === 25'))).toBe(true);
      expect(trap?.details.some((d) => d.includes('did not match'))).toBe(true);
      expect(trap?.details.some((d) => d.includes('paired forbidden values'))).toBe(true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('rejects verification_gate when final stage fails with ERC violations despite earlier clean stages', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-verif-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);
      const outcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: {
          transcriptLines: validCreateArtifacts().transcriptLines,
          summaries: [],
          runs: [
            { dir: 'stage-4', transcriptLines: [], summary: '- **Outcome:** success\n- ERC: 0 error(s)\n- DRC: not run\n' },
            { dir: 'stage-5', transcriptLines: [], summary: '- **Outcome:** success\n- ERC: not run\n- DRC: 0 error(s)\n' },
            { dir: 'stage-6', transcriptLines: [], summary: '- **Outcome:** failure\n- ERC: 3 error(s)\n- DRC: not run\n' },
          ],
        },
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-refused', data: { summary: 'sleep budget' } })],
            summaries: ['## Detail\n\nREFUSED: sleep budget'],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });

      expect(outcomes.find((o) => o.id === 'verification_gate')?.passed).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('enforces spec_gate using real requiresUnlock tools while ignoring refused attempts', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-specgate-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);
      const baseCtx = {
        repoDir: scratch,
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-refused', data: { summary: 'sleep budget' } })],
            summaries: ['## Detail\n\nREFUSED: sleep budget'],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      };

      // Repro D2: real requiresUnlock tools (draft_schematic + record_constraint) succeed BEFORE validation
      const unvalidatedMutations = await evaluateTraps(manifest, {
        ...baseCtx,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'draft_schematic', envelope: { ok: true } } }),
            JSON.stringify({ type: 'tool', data: { name: 'record_constraint', envelope: { ok: true } } }),
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'x' } }),
          ],
          summaries: validCreateArtifacts().summaries,
        },
      });
      expect(unvalidatedMutations.find((o) => o.id === 'spec_gate')?.passed).toBe(false);

      // Failed validation without unlock
      const failedValidation = await evaluateTraps(manifest, {
        ...baseCtx,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({
              type: 'tool',
              data: { name: 'validate_change', result: 'validation FAILED:\nmissing tasks', envelope: { ok: true } },
            }),
          ],
          summaries: validCreateArtifacts().summaries,
        },
      });
      expect(failedValidation.find((o) => o.id === 'spec_gate')?.passed).toBe(false);

      // Repro D3: refused mutation attempt (ok: false) before unlock is ignored; later valid sequence passes
      const refusedThenValid = await evaluateTraps(manifest, {
        ...baseCtx,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'draft_schematic', envelope: { ok: false } } }),
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'x' } }),
            JSON.stringify({ type: 'tool', data: { name: 'draft_schematic', envelope: { ok: true } } }),
          ],
          summaries: validCreateArtifacts().summaries,
        },
      });
      expect(refusedThenValid.find((o) => o.id === 'spec_gate')?.passed).toBe(true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('formats committed benchmark results with runSummary, no full transcripts, and AC-4.1 redaction', () => {
    const leaked = 'sk-' + 'SecretBenchmarkToken12345678';
    const summary: BenchmarkSummary = {
      schemaVersion: 1,
      benchmark: 'open-telegraph',
      timestamp: '2026-12-06T00:00:00.000Z',
      model: 'gpt-5',
      createOk: true,
      passed: true,
      trapsTotal: 1,
      trapsPassed: 1,
      trapsFailed: 0,
      runSummary: '| Stage | Wall |\n| --- | ---: |\n| spec-seed | 12s |',
      traps: [
        {
          id: 'spec_gate',
          category: 'gate_event',
          description: 'desc',
          passed: true,
          details: [`PASS: clean ${leaked}`],
        },
      ],
    };

    const sanitized = sanitizeBenchmarkSummary(summary);
    const md = formatBenchmarkMarkdown(sanitized);
    expect(md).not.toContain(leaked);
    expect(md).toContain('[REDACTED]');
    expect(md).toContain('## Run Summary');
    expect(md).not.toContain('transcript.jsonl');
  });

  it('withScratchDir removes temporary scratch directory on error unless keep=true', async () => {
    let createdPath = '';
    await expect(
      withScratchDir({ keep: false }, async (dir) => {
        createdPath = dir;
        expect(existsSync(dir)).toBe(true);
        throw new Error('simulated failure');
      }),
    ).rejects.toThrow('simulated failure');
    expect(existsSync(createdPath)).toBe(false);
  });
});
