import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import {
  buildVitestFilter,
  isolatedProviderEnv,
  mergeLegResult,
  parseVitestAcResults,
  promoteEvidence,
  providerApiKeyEnv,
  providerDefaultModel,
  readStatusJson,
  renderBadgesMarkdown,
  renderReadmeLiveAcceptanceSection,
  scanRepoTrackedSecrets,
  scanSecretsInDirectory,
  updateReadmeMarkers,
  validateLegsForFinalize,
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

async function runVitestForProvider(opts: {
  repoRoot: string;
  model: string;
  provider: ProviderName;
  stagingDir: string;
  reportPath: string;
  testFilter?: string;
}): Promise<{ report: unknown; exitCode: number }> {
  const pattern = buildVitestFilter(opts.model, opts.testFilter);

  const res = await execa(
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
        ...isolatedProviderEnv(opts.provider),
        COPPERHEAD_EXPORT_TRANSCRIPTS_DIR: opts.stagingDir,
        COPPERHEAD_EXPORT_PROVIDER: opts.provider,
      },
    },
  );

  if (!existsSync(opts.reportPath)) {
    return { report: null, exitCode: res.exitCode ?? 1 };
  }
  return {
    report: JSON.parse(await readFile(opts.reportPath, 'utf8')),
    exitCode: res.exitCode ?? 1,
  };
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
    const initialRun = await runVitestForProvider({
      repoRoot,
      model,
      provider,
      stagingDir,
      reportPath: initialReportPath,
    });
    const outcomes = parseVitestAcResults(initialRun.report);

    if (!initialRun.report || outcomes.size === 0) {
      const reason = `Vitest produced no AC results for ${provider} (exit code ${initialRun.exitCode})`;
      const failedLeg: LegResult = {
        provider,
        model,
        keyPresent: true,
        timestamp,
        criteria: {},
        reportError: reason,
      };
      await writeFile(outPath, JSON.stringify(failedLeg, null, 2) + '\n', 'utf8');
      console.error(`[live-acceptance] ${reason}`);
      return 1;
    }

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

      // Retry failed AC once per design D1/Risks (strictly scoped to this provider suite)
      console.log(`[live-acceptance] ${provider} ${acId}: retrying once after initial failure`);
      const retryReportPath = path.join(tmpDir, `retry-${acId}.json`);
      const retryRun = await runVitestForProvider({
        repoRoot,
        model,
        provider,
        stagingDir,
        reportPath: retryReportPath,
        testFilter: first.title,
      });
      const retryOutcome = parseVitestAcResults(retryRun.report).get(acId);
      const passedOnRetry = retryOutcome?.passed === true;
      const retryError = !retryOutcome
        ? `Retry produced no report for ${acId} (exit code ${retryRun.exitCode})`
        : retryOutcome.error ?? first.error;
      criteria[acId] = {
        status: passedOnRetry ? 'passed' : 'failed',
        retries: 1,
        flaked: passedOnRetry,
        ...(retryOutcome?.durationMs !== undefined ? { durationMs: retryOutcome.durationMs } : {}),
        ...(!passedOnRetry && retryError ? { error: retryError } : {}),
      };
    }

    // Strict pre-upload secret scan on staged transcripts so keys never leak via public artifacts.
    const stagedHits = await scanSecretsInDirectory(path.join(stagingDir, provider), {
      rootDir: stagingDir,
      strict: true,
    });
    if (stagedHits.length > 0) {
      for (const hit of stagedHits) {
        console.error(
          `AC-4.1 pre-upload redaction failure in staged artifact ${hit.file}:${hit.line} (${hit.pattern})`,
        );
      }
      await rm(path.join(stagingDir, provider), { recursive: true, force: true });
      const redactedLeg: LegResult = {
        provider,
        model,
        keyPresent: true,
        timestamp,
        criteria: {},
        reportError: `Staged transcript matched AC-4.1 secret pattern (${stagedHits[0]!.file})`,
      };
      await writeFile(outPath, JSON.stringify(redactedLeg, null, 2) + '\n', 'utf8');
      return 1;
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
  const shouldUpdateReadme = flags['update-readme'] === true;
  const expectedProviders: ProviderName[] =
    typeof flags['expected-providers'] === 'string'
      ? flags['expected-providers']
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => asProvider(s))
      : [];

  let status = await readStatusJson(statusPath);
  const legFiles = existsSync(legsDir)
    ? (await readdir(legsDir)).filter((f) => f.endsWith('.json')).sort()
    : [];

  const legs: LegResult[] = [];
  for (const file of legFiles) {
    legs.push(JSON.parse(await readFile(path.join(legsDir, file), 'utf8')) as LegResult);
  }

  const validationErrors = validateLegsForFinalize(legs, expectedProviders);
  if (validationErrors.length > 0) {
    for (const err of validationErrors) {
      console.error(`[live-acceptance] finalize error: ${err}`);
    }
    return 1;
  }

  let anyFailures = false;

  for (const leg of legs) {
    if (leg.keyPresent && shouldPromote) {
      const passedIds = Object.entries(leg.criteria)
        .filter(([, entry]) => entry.status === 'passed')
        .map(([acId]) => acId);

      const { promoted, hits, blockedReasons } = await promoteEvidence({
        repoRoot,
        stagingDir,
        provider: leg.provider,
        passedAcIds: passedIds,
      });

      for (const reason of blockedReasons) {
        console.error(`[live-acceptance] ${reason}`);
        anyFailures = true;
      }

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

  if (shouldUpdateReadme) {
    const readmePath = path.join(repoRoot, 'README.md');
    const readmeText = await readFile(readmePath, 'utf8');
    const updatedReadme = updateReadmeMarkers(readmeText, renderReadmeLiveAcceptanceSection(status));
    await writeFile(readmePath, updatedReadme, 'utf8');
  }

  if (shouldCheckSecrets) {
    const extraCandidates = ['status.json', ...(shouldUpdateReadme ? ['README.md'] : [])];
    if (existsSync(path.join(repoRoot, 'demo-runs'))) {
      for (const entry of await readdir(path.join(repoRoot, 'demo-runs'), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('ac-')) {
          extraCandidates.push(path.join('demo-runs', entry.name));
        }
      }
    }
    const treeHits = await scanRepoTrackedSecrets(repoRoot, extraCandidates);
    const demoHits = await scanSecretsInDirectory(path.join(repoRoot, 'demo-runs'), {
      rootDir: repoRoot,
      strict: true,
    });
    const allHits = [...treeHits, ...demoHits];
    if (allHits.length > 0) {
      for (const hit of allHits) {
        console.error(`AC-4.1 secret match found in ${hit.file}:${hit.line} (${hit.pattern})`);
      }
      return 1;
    }
    console.log('[live-acceptance] AC-4.1 tracked-tree + demo-runs secret check passed (0 matches)');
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
  const extraCandidates = ['status.json'];
  if (existsSync(path.join(rootDir, 'demo-runs'))) {
    for (const entry of await readdir(path.join(rootDir, 'demo-runs'), { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('ac-')) {
        extraCandidates.push(path.join('demo-runs', entry.name));
      }
    }
  }
  const treeHits = await scanRepoTrackedSecrets(rootDir, extraCandidates);
  const demoHits = await scanSecretsInDirectory(path.join(rootDir, 'demo-runs'), {
    rootDir,
    strict: true,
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
  process.exitCode = code;
}

main().catch((err: unknown) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
