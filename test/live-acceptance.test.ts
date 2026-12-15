import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import {
  buildVitestFilter,
  isolatedProviderEnv,
  mergeLegResult,
  parseVitestAcResults,
  promoteEvidence,
  readStatusJson,
  renderBadgesMarkdown,
  renderReadmeLiveAcceptanceSection,
  scanRepoTrackedSecrets,
  scanSecretsInDirectory,
  updateReadmeMarkers,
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
  it('parses Vitest JSON assertion results (AC-3.x and AC-4.1) and ignores skipped assertions', () => {
    const report = {
      testResults: [
        {
          assertionResults: [
            { title: 'AC-3.1: net rename propagates, ERC clean, one commit, surgical diff (AC-3.7)', status: 'passed', duration: 1200 },
            { title: 'AC-3.4: budget-violating pullup is refused, citing the budget', status: 'failed', duration: 2400, failureMessages: ['boom'] },
            { title: 'AC-4.1: no API key material anywhere in the tree after a real run', status: 'passed', duration: 300 },
            { title: 'AC-3.1: skipped leg', status: 'skipped' },
          ],
        },
      ],
    };

    const parsed = parseVitestAcResults(report);
    expect(parsed.size).toBe(3);
    expect(parsed.get('AC-3.1')).toMatchObject({ acId: 'AC-3.1', passed: true, durationMs: 1200 });
    expect(parsed.get('AC-3.4')).toMatchObject({ acId: 'AC-3.4', passed: false, error: 'boom' });
    expect(parsed.get('AC-4.1')).toMatchObject({ acId: 'AC-4.1', passed: true });
  });

  it('marks missing-key legs honestly as not_run without fabricating lastRunAt', () => {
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
    expect(updated.providers.anthropic.lastRunAt).toBeNull();
    expect(updated.criteria['AC-3.1']!.providers.anthropic.status).toBe('not_run');
    expect(updated.criteria['AC-3.1']!.providers.anthropic.lastRunAt).toBeNull();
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
        'AC-3.1': { status: 'passed', retries: 0, flaked: false, evidenceDir: 'demo-runs/ac-3.1/openai' },
        'AC-3.4': { status: 'passed', retries: 1, flaked: true, evidenceDir: 'demo-runs/ac-3.4/openai' },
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
      evidenceDir: 'demo-runs/ac-3.4/openai',
    });
  });

  it('promotes passing transcripts per provider without overwriting across providers', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'copperhead-promote-'));
    try {
      const repoRoot = path.join(root, 'repo');
      const stagingDir = path.join(root, 'staging');
      await mkdir(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'openai'), { recursive: true });
      await writeFile(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'openai', 'stale.txt'), 'old', 'utf8');

      for (const provider of ['openai', 'anthropic'] as const) {
        await mkdir(path.join(stagingDir, provider, 'ac-3.1'), { recursive: true });
        await writeFile(path.join(stagingDir, provider, 'ac-3.1', 'transcript.jsonl'), '{"type":"run-end"}\n', 'utf8');
        await writeFile(
          path.join(stagingDir, provider, 'ac-3.1', 'summary.md'),
          `# ${provider} run\n- **Exit path:** done\n`,
          'utf8',
        );
      }

      const resOpenai = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'openai',
        passedAcIds: ['AC-3.1'],
      });
      const resAnthropic = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'anthropic',
        passedAcIds: ['AC-3.1'],
      });

      expect(resOpenai.promoted).toEqual({ 'AC-3.1': 'demo-runs/ac-3.1/openai' });
      expect(resAnthropic.promoted).toEqual({ 'AC-3.1': 'demo-runs/ac-3.1/anthropic' });
      expect(existsSync(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'openai', 'stale.txt'))).toBe(false);
      expect(await readFile(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'openai', 'summary.md'), 'utf8')).toContain('# openai run');
      expect(await readFile(path.join(repoRoot, 'demo-runs', 'ac-3.1', 'anthropic', 'summary.md'), 'utf8')).toContain('# anthropic run');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to promote runs whose Exit path is provider-error', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'copperhead-provider-err-'));
    try {
      const repoRoot = path.join(root, 'repo');
      const stagingDir = path.join(root, 'staging');
      await mkdir(repoRoot, { recursive: true });
      await mkdir(path.join(stagingDir, 'openai', 'ac-3.6'), { recursive: true });
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.6', 'transcript.jsonl'), '{"type":"run-failed"}\n', 'utf8');
      await writeFile(
        path.join(stagingDir, 'openai', 'ac-3.6', 'summary.md'),
        '# Run summary\n\n- **Outcome:** failure\n- **Exit path:** provider-error\n- **Tokens:** 0 in / 0 out\n',
        'utf8',
      );

      const res = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'openai',
        passedAcIds: ['AC-3.6'],
      });

      expect(res.promoted).toEqual({});
      expect(res.blockedReasons.some((r) => r.includes('provider-error'))).toBe(true);
      expect(existsSync(path.join(repoRoot, 'demo-runs', 'ac-3.6'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks real sk- keys in candidate transcripts while allowing ordinary PCB hyphenated words', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'copperhead-secret-block-'));
    try {
      const repoRoot = path.join(root, 'repo');
      const stagingDir = path.join(root, 'staging');
      await mkdir(repoRoot, { recursive: true });

      // Ordinary PCB vocabulary must NOT trigger false positives after src redaction.
      await mkdir(path.join(stagingDir, 'openai', 'ac-3.1'), { recursive: true });
      await writeFile(
        path.join(stagingDir, 'openai', 'ac-3.1', 'transcript.jsonl'),
        '{"note":"Pads use a non-solder-mask-defined-pad-geometry; see the task-description_for_layout_stage."}\n',
        'utf8',
      );
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.1', 'summary.md'), '# Summary\n- **Exit path:** done\n', 'utf8');

      const cleanRes = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'openai',
        passedAcIds: ['AC-3.1'],
      });
      expect(cleanRes.hits).toEqual([]);
      expect(cleanRes.promoted).toEqual({ 'AC-3.1': 'demo-runs/ac-3.1/openai' });

      // Real key must still hard-fail and block promotion.
      await mkdir(path.join(stagingDir, 'openai', 'ac-3.4'), { recursive: true });
      const leaked = 'sk-' + 'LeakedTestKeyValue1234567890';
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.4', 'transcript.jsonl'), `{"secret":"${leaked}"}\n`, 'utf8');
      await writeFile(path.join(stagingDir, 'openai', 'ac-3.4', 'summary.md'), '# Summary\n- **Exit path:** done\n', 'utf8');

      const blockedRes = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: 'openai',
        passedAcIds: ['AC-3.4'],
      });

      expect(blockedRes.promoted).toEqual({});
      expect(blockedRes.hits.length).toBeGreaterThan(0);
      expect(blockedRes.hits[0]!.file).toContain('transcript.jsonl');
      expect(existsSync(path.join(repoRoot, 'demo-runs', 'ac-3.4'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scans git-tracked files (including manual-tests and .copperhead), skips gitignored .env, and passes on this repo', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    expect(await scanRepoTrackedSecrets(repoRoot)).toEqual([]);

    const tmpRepo = await mkdtemp(path.join(tmpdir(), 'copperhead-git-scan-'));
    try {
      await execa('git', ['init', '-q'], { cwd: tmpRepo });
      await execa('git', ['config', 'user.name', 'test'], { cwd: tmpRepo });
      await execa('git', ['config', 'user.email', 'test@local'], { cwd: tmpRepo });
      await writeFile(path.join(tmpRepo, '.gitignore'), '.env\n', 'utf8');
      const leaked = 'sk-' + 'LeakedTrackedSecret1234567890';
      // Untracked gitignored .env must NOT fail repo scan
      await writeFile(path.join(tmpRepo, '.env'), `OPENAI_API_KEY=${leaked}\n`, 'utf8');
      await mkdir(path.join(tmpRepo, 'test'), { recursive: true });
      // Synthetic unit test file excluded by path without brittle hash list
      await writeFile(path.join(tmpRepo, 'test', 'new-redact.test.ts'), `const k = "${leaked}";\n`, 'utf8');
      await execa('git', ['add', '.gitignore', 'test/new-redact.test.ts'], { cwd: tmpRepo });
      await execa('git', ['commit', '-q', '-m', 'init'], { cwd: tmpRepo });

      expect(await scanRepoTrackedSecrets(tmpRepo)).toEqual([]);

      // Tracked secret in manual-tests/ MUST be detected
      await mkdir(path.join(tmpRepo, 'manual-tests'), { recursive: true });
      await writeFile(path.join(tmpRepo, 'manual-tests', 'leak.txt'), `${leaked}\n`, 'utf8');
      await execa('git', ['add', 'manual-tests/leak.txt'], { cwd: tmpRepo });

      const hits = await scanRepoTrackedSecrets(tmpRepo);
      expect(hits).toEqual([{ file: 'manual-tests/leak.txt', line: 1, pattern: 'AC-4.1 sk- key' }]);
    } finally {
      await rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it('keeps retry filter scoped to target provider, includes safety net on full run, and strips competing keys', () => {
    const fullFilter = buildVitestFilter('gpt-5');
    expect(new RegExp(fullFilter).test('agent loop with gpt-5 > AC-3.1: net rename')).toBe(true);
    expect(new RegExp(fullFilter).test('safety net > AC-4.1: no API key material')).toBe(true);
    expect(new RegExp(fullFilter).test('agent loop with claude > AC-3.1: net rename')).toBe(false);

    const retryFilter = buildVitestFilter('gpt-5', 'AC-3.1: net rename (AC-3.7)');
    expect(new RegExp(retryFilter).test('agent loop with gpt-5 > AC-3.1: net rename (AC-3.7)')).toBe(true);
    expect(new RegExp(retryFilter).test('agent loop with claude > AC-3.1: net rename (AC-3.7)')).toBe(false);

    const ac41RetryFilter = buildVitestFilter('gpt-5', 'AC-4.1: no API key material anywhere in the tree after a real run');
    expect(new RegExp(ac41RetryFilter).test('safety net > AC-4.1: no API key material anywhere in the tree after a real run')).toBe(true);
    expect(new RegExp(ac41RetryFilter).test('agent loop with claude > AC-3.1: net rename (AC-3.7)')).toBe(false);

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

  it('updates README markers with per-AC evidence links and validates status.json schema', async () => {
    const status = seedStatus();
    status.criteria['AC-3.1']!.providers.openai.status = 'passed';
    status.criteria['AC-3.1']!.providers.openai.evidenceDir = 'demo-runs/ac-3.1/openai';
    const block = renderReadmeLiveAcceptanceSection(status);
    expect(block).toContain('[`passed`](demo-runs/ac-3.1/openai/summary.md)');

    const updated = updateReadmeMarkers(
      'Intro\n<!-- live-acceptance:begin -->\nold\n<!-- live-acceptance:end -->\nOutro',
      block,
    );
    expect(updated).toContain('Intro');
    expect(updated).toContain('Outro');
    expect(updated).not.toContain('\nold\n');

    const tmpDir = await mkdtemp(path.join(tmpdir(), 'copperhead-bad-status-'));
    try {
      const badPath = path.join(tmpDir, 'status.json');
      await writeFile(badPath, '{"schemaVersion":1}\n', 'utf8');
      await expect(readStatusJson(badPath)).rejects.toThrow(/missing required/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
