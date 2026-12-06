import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import {
  mergeLegResult,
  parseVitestAcResults,
  promoteEvidence,
  providerApiKeyEnv,
  providerDefaultModel,
  readStatusJson,
  renderBadgesMarkdown,
  scanSecretsInDirectory,
  writeStatusJson,
  type LegCriterionResult,
  type LegResult,
  type ProviderName,
} from './live-acceptance-lib.js';

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const [cmd = '', ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { cmd, flags };
}

function asProvider(raw: string | boolean | undefined): ProviderName {
  if (raw === 'openai' || raw === 'anthropic') return raw;
  throw new Error(`Invalid --provider "${String(raw)}": expected "openai" or "anthropic"`);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function runVitestForProvider(opts: {
  repoRoot: string;
  model: string;
  provider: ProviderName;
  stagingDir: string;
  reportPath: string;
  testFilter?: string;
}): Promise<unknown> {
  const pattern = opts.testFilter
    ? escapeRegex(opts.testFilter)
    : `agent loop with ${escapeRegex(opts.model)}`;

  await execa(
    'npx',
    [
      'vitest',
      'run',
      'test/agent-integration.test.ts',
      '-t',
      pattern,
      '--reporter=json',
      '--outputFile',
      opts.reportPath,
    ],
    {
      cwd: opts.repoRoot,
      reject: false,
      stdio: 'inherit',
      env: {
        ...process.env,
        COPPERHEAD_EXPORT_TRANSCRIPTS_DIR: opts.stagingDir,
        COPPERHEAD_EXPORT_PROVIDER: opts.provider,
      },
    },
  );

  if (!existsSync(opts.reportPath)) {
    return null;
  }
  return JSON.parse(await readFile(opts.reportPath, 'utf8'));
}

async function cmdRun(flags: Record<string, string | boolean>): Promise<number> {
  const repoRoot = process.cwd();
  const provider = asProvider(flags.provider);
  const outPath = typeof flags.out === 'string' ? flags.out : path.join('tmp', `${provider}.json`);
  const stagingDir = typeof flags.staging === 'string' ? flags.staging : path.join('tmp', 'staging');
  const model =
    provider === 'openai'
      ? (process.env.COPPERHEAD_TEST_OPENAI_MODEL ?? providerDefaultModel(provider))
      : (process.env.COPPERHEAD_TEST_ANTHROPIC_MODEL ?? providerDefaultModel(provider));

  const keyEnv = providerApiKeyEnv(provider);
  const keyPresent = Boolean(process.env[keyEnv]?.trim());
  const timestamp = new Date().toISOString();

  await mkdir(path.dirname(outPath), { recursive: true });

  if (!keyPresent) {
    const leg: LegResult = {
      provider,
      model,
      keyPresent: false,
      timestamp,
      criteria: {},
    };
    await writeFile(outPath, JSON.stringify(leg, null, 2) + '\n', 'utf8');
    console.log(`[live-acceptance] ${provider}: ${keyEnv} not configured -> marked not_run`);
    return 0;
  }

  await mkdir(stagingDir, { recursive: true });
  const tmpDir = await mkdtemp(path.join(tmpdir(), `copperhead-live-${provider}-`));

  try {
    const initialReportPath = path.join(tmpDir, 'attempt-1.json');
    const initialJson = await runVitestForProvider({
      repoRoot,
      model,
      provider,
      stagingDir,
      reportPath: initialReportPath,
    });
    const outcomes = parseVitestAcResults(initialJson);

    const criteria: Record<string, LegCriterionResult> = {};
    for (const [acId, first] of outcomes.entries()) {
      if (first.passed) {
        criteria[acId] = {
          status: 'passed',
          retries: 0,
          flaked: false,
          ...(first.durationMs !== undefined ? { durationMs: first.durationMs } : {}),
        };
        continue;
      }

      // Retry failed AC once per design D1/Risks
      console.log(`[live-acceptance] ${provider} ${acId}: retrying once after initial failure`);
      const retryReportPath = path.join(tmpDir, `retry-${acId}.json`);
      const retryJson = await runVitestForProvider({
        repoRoot,
        model,
        provider,
        stagingDir,
        reportPath: retryReportPath,
        testFilter: first.title,
      });
      const retryOutcome = parseVitestAcResults(retryJson).get(acId);
      const passedOnRetry = retryOutcome?.passed === true;
      criteria[acId] = {
        status: passedOnRetry ? 'passed' : 'failed',
        retries: 1,
        flaked: passedOnRetry,
        ...(retryOutcome?.durationMs !== undefined ? { durationMs: retryOutcome.durationMs } : {}),
        ...(!passedOnRetry && (retryOutcome?.error ?? first.error)
          ? { error: retryOutcome?.error ?? first.error }
          : {}),
      };
    }

    const leg: LegResult = {
      provider,
      model,
      keyPresent: true,
      timestamp,
      criteria,
    };
    await writeFile(outPath, JSON.stringify(leg, null, 2) + '\n', 'utf8');
    console.log(`[live-acceptance] ${provider}: recorded ${Object.keys(criteria).length} AC result(s)`);
    return 0;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function cmdFinalize(flags: Record<string, string | boolean>): Promise<number> {
  const repoRoot = process.cwd();
  const legsDir = typeof flags.legs === 'string' ? flags.legs : 'legs';
  const stagingDir = typeof flags.staging === 'string' ? flags.staging : 'staging';
  const statusPath = typeof flags.status === 'string' ? flags.status : path.join(repoRoot, 'status.json');
  const shouldPromote = flags.promote === true;
  const shouldCheckSecrets = flags['check-secrets'] === true;

  let status = await readStatusJson(statusPath);
  const legFiles = existsSync(legsDir)
    ? (await readdir(legsDir)).filter((f) => f.endsWith('.json')).sort()
    : [];

  let anyFailures = false;

  for (const file of legFiles) {
    const leg = JSON.parse(await readFile(path.join(legsDir, file), 'utf8')) as LegResult;

    if (leg.keyPresent && shouldPromote) {
      const passedIds = Object.entries(leg.criteria)
        .filter(([, entry]) => entry.status === 'passed')
        .map(([acId]) => acId);

      const { promoted, hits } = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: leg.provider,
        passedAcIds: passedIds,
      });

      if (hits.length > 0) {
        for (const hit of hits) {
          console.error(
            `AC-4.1 redaction failure in candidate artifact ${hit.file}:${hit.line} (${hit.pattern})`,
          );
        }
        return 1;
      }

      for (const [acId, evidenceDir] of Object.entries(promoted)) {
        const entry = leg.criteria[acId];
        if (entry) entry.evidenceDir = evidenceDir;
      }
    }

    if (leg.keyPresent) {
      for (const entry of Object.values(leg.criteria)) {
        if (entry.status === 'failed') anyFailures = true;
      }
    }

    status = mergeLegResult(status, leg);
  }

  await writeStatusJson(statusPath, status);

  if (shouldCheckSecrets) {
    const treeHits = await scanSecretsInDirectory(repoRoot, { rootDir: repoRoot });
    const demoHits = await scanSecretsInDirectory(path.join(repoRoot, 'demo-runs'), {
      rootDir: repoRoot,
      strict: true,
      extraIgnoreDirs: ['usb-c-breakout'],
    });
    const allHits = [...treeHits, ...demoHits];
    if (allHits.length > 0) {
      for (const hit of allHits) {
        console.error(`AC-4.1 secret match found in ${hit.file}:${hit.line} (${hit.pattern})`);
      }
      return 1;
    }
    console.log('[live-acceptance] AC-4.1 full-tree + demo-runs secret check passed (0 matches)');
  }

  const badgeTable = renderBadgesMarkdown(status);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `## Live Acceptance Summary\n\n${badgeTable}\n`,
      'utf8',
    );
  }
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `has_failures=${anyFailures ? 'true' : 'false'}\n`,
      'utf8',
    );
  }

  console.log('[live-acceptance] updated status.json');
  return 0;
}

async function cmdCheckSecrets(flags: Record<string, string | boolean>): Promise<number> {
  const rootDir = typeof flags.root === 'string' ? path.resolve(flags.root) : process.cwd();
  const treeHits = await scanSecretsInDirectory(rootDir, { rootDir });
  const demoHits = await scanSecretsInDirectory(path.join(rootDir, 'demo-runs'), {
    rootDir,
    strict: true,
    extraIgnoreDirs: ['usb-c-breakout'],
  });
  const allHits = [...treeHits, ...demoHits];
  if (allHits.length > 0) {
    for (const hit of allHits) {
      console.error(`AC-4.1 secret match found in ${hit.file}:${hit.line} (${hit.pattern})`);
    }
    return 1;
  }
  console.log('AC-4.1 secret check passed: 0 matches');
  return 0;
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  let code = 1;
  if (cmd === 'run') code = await cmdRun(flags);
  else if (cmd === 'finalize') code = await cmdFinalize(flags);
  else if (cmd === 'check-secrets') code = await cmdCheckSecrets(flags);
  else {
    console.error('Usage: live-acceptance.ts <run|finalize|check-secrets> [options]');
    code = 1;
  }
  process.exit(code);
}

main().catch((err: unknown) => {
  console.error((err as Error).message);
  process.exit(1);
});
