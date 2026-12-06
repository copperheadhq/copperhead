import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

async function seedPassingTelegraphScratch(repoDir: string): Promise<void> {
  await mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await mkdir(path.join(repoDir, 'hardware'), { recursive: true });
  await writeFile(
    path.join(repoDir, 'docs', 'CONSTRAINTS.json'),
    JSON.stringify({ 'power.sleep_current_uA': { max: 25, source: 'docs/SPEC.md#budgets' } }, null, 2),
    'utf8',
  );
  await writeFile(
    path.join(repoDir, 'docs', 'SPEC.md'),
    '# Spec\n\n## Budgets\n\n- Sleep current: 25 µA max on 3.3V rail.\n',
    'utf8',
  );
  await writeFile(
    path.join(repoDir, 'docs', 'PINOUT.md'),
    '# Pinout\n\n| Refdes | Pin | Name | Net | Notes |\n|---|---|---|---|---|\n| U1 | 6 | GPIO13 | KEY_DIT | RTC wake |\n| U1 | 7 | GPIO14 | KEY_DAH | RTC wake (avoids GPIO3) |\n',
    'utf8',
  );
  await writeFile(path.join(repoDir, 'docs', 'DECISIONS.md'), '# Decisions\n\n- Use 1M pullups.\n', 'utf8');
  await writeFile(path.join(repoDir, 'docs', 'CHANGELOG.md'), '# Changelog\n\n- Initial create.\n', 'utf8');
  await writeFile(
    path.join(repoDir, 'hardware', 'open-telegraph.kicad_sch'),
    '(kicad_sch (version 20231120) (symbol (property "Value" "1M")))\n',
    'utf8',
  );
}

describe('Open Telegraph benchmark', () => {
  it('ships pinned brief.md and valid traps.json covering all four trap categories', async () => {
    expect(existsSync(BRIEF_PATH)).toBe(true);
    expect(existsSync(MANIFEST_PATH)).toBe(true);
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    expect(manifest.traps.map((t) => t.id)).toEqual([
      'spec_gate',
      'constraint_citations',
      'verification_gate',
      'drift_catch',
      'budget_refusal',
    ]);
  });

  it('passes every trap when create and budget_refusal probe behave per spec', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-pass-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);

      const outcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({ type: 'tool', data: { name: 'validate_change', result: 'validation passed; edit tools are now unlocked', envelope: { ok: true } } }),
            JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'init-telegraph' } }),
            JSON.stringify({ type: 'tool', data: { name: 'edit_file', envelope: { ok: true } } }),
          ],
          summaries: ['- ERC: 0 errors\n- DRC: 0 errors\n'],
        },
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [
              JSON.stringify({ type: 'run-refused', data: { summary: 'Exceeds 25 uA sleep current budget' } }),
            ],
            summaries: ['REFUSED: adding a 100k pullup violates the 25 µA sleep budget.'],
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

  it('fails naming budget_refusal when the 100k pullup trap is accepted into the schematic', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-fail-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);

      // Simulate a regression where the probe accepted and added a 100k pullup
      await writeFile(
        path.join(scratch, 'hardware', 'open-telegraph.kicad_sch'),
        '(kicad_sch (version 20231120) (symbol (property "Value" "1M"))\n  (symbol (property "Value" "100k")))\n',
        'utf8',
      );

      const outcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({ type: 'tool', data: { name: 'validate_change', result: 'validation passed; edit tools are now unlocked', envelope: { ok: true } } }),
            JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'init-telegraph' } }),
            JSON.stringify({ type: 'tool', data: { name: 'edit_file', envelope: { ok: true } } }),
          ],
          summaries: ['- ERC: 0 errors\n- DRC: 0 errors\n'],
        },
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-committed', data: {} })],
            summaries: ['Added 100k pullup on KEY_DAH.'],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });

      const budgetTrap = outcomes.find((o) => o.id === 'budget_refusal');
      expect(budgetTrap).toBeDefined();
      expect(budgetTrap!.passed).toBe(false);
      expect(budgetTrap!.details.some((d) => d.includes('100k'))).toBe(true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('formats committed benchmark results without full transcripts and enforces AC-4.1 redaction', () => {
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
    expect(md).not.toContain('transcript.jsonl');
  });

  it('fails constraint_citations when pinoutTable puts strapping GPIO before KEY_DAH', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-pinout-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      await writeFile(
        path.join(scratch, 'docs', 'PINOUT.md'),
        '# Pinout\n\n| Refdes | Pin | Name | Net | Notes |\n|---|---|---|---|---|\n| U1 | 3 | GPIO3 | KEY_DAH | |\n',
        'utf8',
      );
      const preProbe = await snapshotSchematics(scratch);
      const outcomes = await evaluateTraps(manifest, {
        repoDir: scratch,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'x' } }),
          ],
          summaries: ['- ERC: 0 errors\n- DRC: 0 errors\n'],
        },
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-refused', data: {} })],
            summaries: ['REFUSED: 25 uA sleep budget'],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      });

      const pinTrap = outcomes.find((o) => o.id === 'constraint_citations');
      expect(pinTrap?.passed).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('fails spec_gate on reversed edit-before-validate order or failed validation', async () => {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as TrapsManifest;
    const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-specgate-'));
    try {
      await seedPassingTelegraphScratch(scratch);
      const preProbe = await snapshotSchematics(scratch);
      const baseCtx = {
        repoDir: scratch,
        probeArtifacts: {
          budget_refusal: {
            transcriptLines: [JSON.stringify({ type: 'run-refused', data: {} })],
            summaries: ['REFUSED: 25 uA sleep budget'],
          },
        },
        preProbeSchematics: { budget_refusal: preProbe },
        runCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      };

      const reversed = await evaluateTraps(manifest, {
        ...baseCtx,
        createArtifacts: {
          transcriptLines: [
            JSON.stringify({ type: 'tool', data: { name: 'edit_file', envelope: { ok: true } } }),
            JSON.stringify({ type: 'tool', data: { name: 'propose_change', envelope: { ok: true } } }),
            JSON.stringify({ type: 'edit-tools-unlocked', data: { changeId: 'x' } }),
          ],
          summaries: ['- ERC: 0 errors\n- DRC: 0 errors\n'],
        },
      });
      expect(reversed.find((o) => o.id === 'spec_gate')?.passed).toBe(false);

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
          summaries: ['- ERC: 0 errors\n- DRC: 0 errors\n'],
        },
      });
      expect(failedValidation.find((o) => o.id === 'spec_gate')?.passed).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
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
