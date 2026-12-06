import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildVitestFilter,
  isolatedProviderEnv,
  mergeLegResult,
  parseVitestAcResults,
  promoteEvidence,
  renderBadgesMarkdown,
  scanSecretsInDirectory,
  validateLegsForFinalize,
  type StatusJson,
} from '../scripts/live-acceptance-lib.js';

function seedStatus(): StatusJson {
  return {
    schemaVersion: 1,
    updatedAt: null,
    providers: {
      openai: { status: 'not_run', model: 'gpt-5', lastRunAt: null, lastGreenAt: null, flakeRate: 0 },
      anthropic: { status: 'not_run', model: 'claude', lastRunAt: null, lastGreenAt: null, flakeRate: 0 },
    },
    criteria: {
      'AC-3.1': {
        title: 'net rename',
        providers: {
          openai: { status: 'not_run', lastRunAt: null, lastGreenAt: null, runs: 0, retries: 0, flakes: 0, evidenceDir: null },
          anthropic: { status: 'not_run', lastRunAt: null, lastGreenAt: null, runs: 0, retries: 0, flakes: 0, evidenceDir: null },
        },
      },
      'AC-3.4': {
        title: 'budget refusal',
        providers: {
          openai: { status: 'not_run', lastRunAt: null, lastGreenAt: null, runs: 0, retries: 0, flakes: 0, evidenceDir: null },
          anthropic: { status: 'not_run', lastRunAt: null, lastGreenAt: null, runs: 0, retries: 0, flakes: 0, evidenceDir: null },
        },
      },
    },
  };
}

describe('live-acceptance helpers', () => {
  it('parses Vitest JSON assertion results and ignores skipped assertions', () => {
    const report = {
      testResults: [
        {
          assertionResults: [
            { title: 'AC-3.1: net rename propagates, ERC clean, one commit, surgical diff (AC-3.7)', status: 'passed', duration: 1200 },
            { title: 'AC-3.4: budget-violating pullup is refused, citing the budget', status: 'failed', duration: 2400, failureMessages: ['boom'] },
            { title: 'AC-3.1: skipped leg', status: 'skipped' },
          ],
        },
      ],
    };

    const parsed = parseVitestAcResults(report);
    expect(parsed.size).toBe(2);
    expect(parsed.get('AC-3.1')).toMatchObject({ acId: 'AC-3.1', passed: true, durationMs: 1200 });
    expect(parsed.get('AC-3.4')).toMatchObject({ acId: 'AC-3.4', passed: false, error: 'boom' });
  });

  it('marks missing-key legs honestly as not_run, never passed', () => {
    const base = seedStatus();
    base.criteria['AC-3.1']!.providers.anthropic.status = 'passed';

    const updated = mergeLegResult(base, {
      provider: 'anthropic',
      model: 'claude',
      keyPresent: false,
      timestamp: '2026-12-06T04:00:00.000Z',
      criteria: {},
    });

    expect(updated.providers.anthropic.status).toBe('not_run');
    expect(updated.criteria['AC-3.1']!.providers.anthropic.status).toBe('not_run');
    expect(updated.criteria['AC-3.4']!.providers.anthropic.status).toBe('not_run');
    expect(renderBadgesMarkdown(updated)).toContain('anthropic-not%20run-6e7681');
  });

  it('tracks retries, flakes, timestamps, and provider rollups', () => {
    const base = seedStatus();
    const updated = mergeLegResult(base, {
      provider: 'openai',
      model: 'gpt-5',
      keyPresent: true,
      timestamp: '2026-12-06T04:05:00.000Z',
      criteria: {
        'AC-3.1': { status: 'passed', retries: 0, flaked: false, evidenceDir: 'demo-runs/ac-3.1' },
        'AC-3.4': { status: 'passed', retries: 1, flaked: true, evidenceDir: 'demo-runs/ac-3.4' },
      },
    });

    expect(updated.providers.openai.status).toBe('passed');
    expect(updated.providers.openai.lastGreenAt).toBe('2026-12-06T04:05:00.000Z');
    expect(updated.providers.openai.flakeRate).toBe(0.5);
    expect(updated.criteria['AC-3.4']!.providers.openai).toMatchObject({
      status: 'passed',
      runs: 1,
      retries: 1,
      flakes: 1,
      evidenceDir: 'demo-runs/ac-3.4',
    });
  });

  it('promotes passing transcripts and replaces stale files in demo-runs/<ac-id>/', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'copperhead-promote-'));
    try {
      const repoRoot = path.join(root, 'repo');
      const stagingDir = path.join(root, 'staging');
      await mkdir(path.join(repoRoot, 'demo-runs', 'ac-3.1'), { recursive: true });
      await writeFile(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'stale.txt'), 'old', 'utf8');

      await mkdir(path.join(stagingDir, 'openai', 'ac-3.1'), { recursive: true });
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.1', 'transcript.jsonl'), '{"type":"run-end"}\n', 'utf8');
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.1', 'summary.md'), '# Summary\nClean run.\n', 'utf8');

      const res = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'openai',
        passedAcIds: ['AC-3.1'],
      });

      expect(res.hits).toEqual([]);
      expect(res.promoted).toEqual({ 'AC-3.1': 'demo-runs/ac-3.1' });
      expect(existsSync(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'stale.txt'))).toBe(false);
      expect(await readFile(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'summary.md'), 'utf8')).toContain('Clean run.');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks promotion and names the file when AC-4.1 secret pattern appears in candidate transcript', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'copperhead-secret-block-'));
    try {
      const repoRoot = path.join(root, 'repo');
      const stagingDir = path.join(root, 'staging');
      await mkdir(repoRoot, { recursive: true });
      await mkdir(path.join(stagingDir, 'openai', 'ac-3.4'), { recursive: true });
      const leaked = 'sk-' + 'LeakedTestKeyValue1234567890';
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.4', 'transcript.jsonl'), `{"secret":"${leaked}"}\n`, 'utf8');
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.4', 'summary.md'), '# Summary\n', 'utf8');

      const res = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'openai',
        passedAcIds: ['AC-3.4'],
      });

      expect(res.promoted).toEqual({});
      expect(res.hits.length).toBeGreaterThan(0);
      expect(res.hits[0]!.file).toContain('transcript.jsonl');
      expect(existsSync(path.join(repoRoot, 'demo-runs', 'ac-3.4'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('AC-4.1 full-tree scan passes on the current repository', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const hits = await scanSecretsInDirectory(repoRoot, { rootDir: repoRoot });
    expect(hits).toEqual([]);
  });

  it('keeps retry filter scoped to target provider and strips competing provider keys', () => {
    const filter = buildVitestFilter('gpt-5', 'AC-3.1: net rename (AC-3.7)');
    expect(filter).toContain('agent loop with gpt-5');
    expect(filter).toContain('AC-3\\.1');
    expect(new RegExp(filter).test('agent loop with gpt-5 > AC-3.1: net rename (AC-3.7)')).toBe(true);
    expect(new RegExp(filter).test('agent loop with claude > AC-3.1: net rename (AC-3.7)')).toBe(false);

    const openaiEnv = isolatedProviderEnv('openai', {
      OPENAI_API_KEY: 'k1',
      ANTHROPIC_API_KEY: 'k2',
      COPPERHEAD_TEST_CODEX: '1',
    });
    expect(openaiEnv.OPENAI_API_KEY).toBe('k1');
    expect(openaiEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(openaiEnv.COPPERHEAD_TEST_CODEX).toBeUndefined();
  });

  it('rejects missing leg files, report errors, or keyed legs with 0 AC outcomes in finalize', () => {
    const missingErrs = validateLegsForFinalize(
      [{ provider: 'openai', model: 'gpt-5', keyPresent: true, timestamp: 't', criteria: { 'AC-3.1': { status: 'passed', retries: 0, flaked: false } } }],
      ['openai', 'anthropic'],
    );
    expect(missingErrs.some((e) => e.includes('anthropic'))).toBe(true);

    const emptyKeyedErrs = validateLegsForFinalize(
      [
        { provider: 'openai', model: 'gpt-5', keyPresent: true, timestamp: 't', criteria: {} },
        { provider: 'anthropic', model: 'claude', keyPresent: false, timestamp: 't', criteria: {} },
      ],
      ['openai', 'anthropic'],
    );
    expect(emptyKeyedErrs.some((e) => e.includes('0 AC results'))).toBe(true);

    const reportErrs = validateLegsForFinalize(
      [
        { provider: 'openai', model: 'gpt-5', keyPresent: true, timestamp: 't', criteria: {}, reportError: 'Vitest crashed' },
        { provider: 'anthropic', model: 'claude', keyPresent: false, timestamp: 't', criteria: {} },
      ],
      ['openai', 'anthropic'],
    );
    expect(reportErrs.some((e) => e.includes('Vitest crashed'))).toBe(true);
  });
});
