import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type ProviderName = 'openai' | 'anthropic';
export type AcStatus = 'passed' | 'failed' | 'not_run';
export type ProviderStatus = 'passed' | 'failed' | 'partial' | 'not_run';

export interface CriterionProviderEntry {
  status: AcStatus;
  lastRunAt: string | null;
  lastGreenAt: string | null;
  runs: number;
  retries: number;
  flakes: number;
  evidenceDir: string | null;
  note?: string;
}

export interface CriterionEntry {
  title: string;
  providers: Record<ProviderName, CriterionProviderEntry>;
}

export interface ProviderSummaryEntry {
  status: ProviderStatus;
  model: string;
  lastRunAt: string | null;
  lastGreenAt: string | null;
  flakeRate: number;
}

export interface StatusJson {
  schemaVersion: number;
  updatedAt: string | null;
  providers: Record<ProviderName, ProviderSummaryEntry>;
  criteria: Record<string, CriterionEntry>;
}

export interface LegCriterionResult {
  status: 'passed' | 'failed';
  retries: number;
  flaked: boolean;
  durationMs?: number;
  evidenceDir?: string | null;
  error?: string;
}

export interface LegResult {
  provider: ProviderName;
  model: string;
  keyPresent: boolean;
  timestamp: string;
  criteria: Record<string, LegCriterionResult>;
  reportError?: string;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildVitestFilter(model: string, testTitle?: string): string {
  const suitePrefix = `agent loop with ${escapeRegex(model)}`;
  if (!testTitle) return suitePrefix;
  return `${suitePrefix}.*${escapeRegex(testTitle)}`;
}

export function isolatedProviderEnv(
  provider: ProviderName,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (provider === 'openai') {
    delete env.ANTHROPIC_API_KEY;
  } else {
    delete env.OPENAI_API_KEY;
  }
  delete env.COPPERHEAD_TEST_CODEX;
  delete env.COPPERHEAD_TEST_CURSOR;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.COPPERHEAD_TEST_COMPAT_MODEL;
  delete env.COPPERHEAD_BASE_URL;
  return env;
}

export function validateLegsForFinalize(
  legs: LegResult[],
  expectedProviders: ProviderName[],
): string[] {
  const errors: string[] = [];
  const byProvider = new Map<ProviderName, LegResult>();
  for (const leg of legs) {
    byProvider.set(leg.provider, leg);
  }
  for (const provider of expectedProviders) {
    const leg = byProvider.get(provider);
    if (!leg) {
      errors.push(`Missing leg result file for expected provider "${provider}"`);
      continue;
    }
    if (leg.reportError) {
      errors.push(`Provider "${provider}" failed to produce a valid test report: ${leg.reportError}`);
      continue;
    }
    if (leg.keyPresent && Object.keys(leg.criteria).length === 0) {
      errors.push(
        `Provider "${provider}" had a key configured but recorded 0 AC results (possible Vitest startup failure)`,
      );
    }
  }
  return errors;
}

export interface VitestAcOutcome {
  acId: string;
  title: string;
  passed: boolean;
  durationMs?: number;
  error?: string;
}

export interface SecretScanHit {
  file: string;
  line: number;
  pattern: string;
}

export const AC_4_1_SECRET_PATTERN = /sk-[A-Za-z0-9_-]{20,}/g;

const CANDIDATE_SECRET_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'AC-4.1 sk- key', regex: /sk-[A-Za-z0-9_-]{20,}/g },
  { name: 'Bearer token', regex: /Bearer\s+[A-Za-z0-9._+/=-]{16,}/gi },
  { name: 'npm token', regex: /npm_[A-Za-z0-9-]{36,}/g },
  { name: 'GitHub token', regex: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { name: 'GitHub PAT', regex: /github_pat_[A-Za-z0-9_]{22,}/g },
  { name: 'Google API key', regex: /AIza[A-Za-z0-9_-]{20,}/g },
  { name: 'Groq API key', regex: /gsk_[A-Za-z0-9]{20,}/g },
];

// SHA-256 digests of synthetic test literals asserted inside existing unit tests
// for redaction/safety checks (stored hashed so scripts/ itself contains no sk- literals).
const ALLOWED_UNIT_TEST_LITERAL_SHA256 = new Set<string>([
  'c8a03d6260989357d9b3775bb33d5e9bdc03b9821c737f891ff8b93ada89fadc',
  'b4409e8fd31a7bd246357c85e590f549f616514ae5873941646ce9fe2aed235c',
  '82be8a4d9cdebab78235e6d0618fdea34065fcb6f498073283ff4ec7376e551a',
  'd67ee745ad52ec11f518527f9dcbd613d798585dad89b4dbe614409be94beb69',
  '73f2c7da62fb47aaf1b1a1709a4c27561dc00d6d222ae1032a254046a3bb934a',
  'a233bc34c7f37540228cca13ac75f8e52fb7a8012d01c10e47f2781c9244dfcd',
  'afaaab9f65f36136a819dfcab138873ae3f7d02f4f9fbc6b0b69ddb50f20f0ef',
  '6197d93d2408f9f830e6b451b325036bd75a9cccf3849d496ec290e67d83ad87',
  'e44218a18fe854e5b974a5e2f57c1a53237c252bab28566ad618c281a8ccea19',
  '6390234553804f723388252b6e640d130c575d0623dcac1c25edd894166ea124',
  '44dfe0c2b329d1da51c627277555861a270d4897d60a49da62a18e137532c007',
]);

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'coverage',
  '.copperhead',
  'manual-tests',
]);

export function providerDefaultModel(provider: ProviderName): string {
  return provider === 'openai' ? 'gpt-5' : 'claude';
}

export function providerApiKeyEnv(provider: ProviderName): string {
  return provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
}

export function extractAcId(title: string): string | null {
  const match = /\b(AC-3\.\d+)\b/i.exec(title.trim());
  return match ? match[1]!.toUpperCase() : null;
}

interface VitestAssertionResult {
  title?: string;
  fullName?: string;
  status?: string;
  duration?: number;
  failureMessages?: string[];
}

interface VitestFileResult {
  assertionResults?: VitestAssertionResult[];
}

interface VitestJsonReport {
  testResults?: VitestFileResult[];
}

export function parseVitestAcResults(vitestJson: unknown): Map<string, VitestAcOutcome> {
  const out = new Map<string, VitestAcOutcome>();
  const report = vitestJson as VitestJsonReport | null | undefined;
  if (!report || !Array.isArray(report.testResults)) return out;

  for (const fileResult of report.testResults) {
    if (!Array.isArray(fileResult.assertionResults)) continue;
    for (const assertion of fileResult.assertionResults) {
      if (assertion.status !== 'passed' && assertion.status !== 'failed') continue;
      const title = assertion.title ?? assertion.fullName ?? '';
      const acId = extractAcId(title);
      if (!acId) continue;
      const outcome: VitestAcOutcome = {
        acId,
        title,
        passed: assertion.status === 'passed',
        ...(typeof assertion.duration === 'number' ? { durationMs: assertion.duration } : {}),
        ...(assertion.failureMessages?.length ? { error: assertion.failureMessages.join('\n') } : {}),
      };
      out.set(acId, outcome);
    }
  }
  return out;
}

function defaultCriterionProvider(): CriterionProviderEntry {
  return {
    status: 'not_run',
    lastRunAt: null,
    lastGreenAt: null,
    runs: 0,
    retries: 0,
    flakes: 0,
    evidenceDir: null,
  };
}

export function mergeLegResult(current: StatusJson, leg: LegResult): StatusJson {
  const next: StatusJson = structuredClone(current);
  next.updatedAt = leg.timestamp;

  const providerSummary = next.providers[leg.provider] ?? {
    status: 'not_run',
    model: leg.model,
    lastRunAt: null,
    lastGreenAt: null,
    flakeRate: 0,
  };
  providerSummary.model = leg.model;
  providerSummary.lastRunAt = leg.timestamp;

  if (!leg.keyPresent) {
    providerSummary.status = 'not_run';
    for (const criterion of Object.values(next.criteria)) {
      const entry = criterion.providers[leg.provider] ?? defaultCriterionProvider();
      entry.status = 'not_run';
      entry.lastRunAt = leg.timestamp;
      delete entry.note;
      criterion.providers[leg.provider] = entry;
    }
    next.providers[leg.provider] = providerSummary;
    return next;
  }

  let anyFailed = false;
  let passedCount = 0;
  let totalCount = 0;
  let totalRuns = 0;
  let totalFlakes = 0;

  for (const [acId, criterion] of Object.entries(next.criteria)) {
    totalCount += 1;
    const prev = criterion.providers[leg.provider] ?? defaultCriterionProvider();
    const res = leg.criteria[acId];
    if (!res) {
      prev.status = 'not_run';
      prev.lastRunAt = leg.timestamp;
      delete prev.note;
    } else {
      prev.status = res.status;
      prev.lastRunAt = leg.timestamp;
      prev.runs += 1;
      prev.retries += res.retries;
      if (res.flaked) prev.flakes += 1;
      if (res.status === 'passed') {
        prev.lastGreenAt = leg.timestamp;
        passedCount += 1;
        if (res.evidenceDir !== undefined) {
          prev.evidenceDir = res.evidenceDir;
        }
      } else {
        anyFailed = true;
      }
      delete prev.note;
    }
    totalRuns += prev.runs;
    totalFlakes += prev.flakes;
    criterion.providers[leg.provider] = prev;
  }

  if (anyFailed) {
    providerSummary.status = 'failed';
  } else if (totalCount > 0 && passedCount === totalCount) {
    providerSummary.status = 'passed';
    providerSummary.lastGreenAt = leg.timestamp;
  } else if (passedCount > 0) {
    providerSummary.status = 'partial';
    providerSummary.lastGreenAt = leg.timestamp;
  } else {
    providerSummary.status = 'not_run';
  }
  providerSummary.flakeRate = totalRuns > 0 ? Number((totalFlakes / totalRuns).toFixed(4)) : 0;
  next.providers[leg.provider] = providerSummary;

  return next;
}

function findPatternHitsInText(
  relPath: string,
  text: string,
  allowUnitTestLiterals: boolean,
  patterns: { name: string; regex: RegExp }[],
): SecretScanHit[] {
  const hits: SecretScanHit[] = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!;
    for (const { name, regex } of patterns) {
      const re = new RegExp(regex.source, regex.flags);
      let match: RegExpExecArray | null;
      while ((match = re.exec(lineText)) !== null) {
        const token = match[0];
        if (allowUnitTestLiterals) {
          const digest = createHash('sha256').update(token).digest('hex');
          if (ALLOWED_UNIT_TEST_LITERAL_SHA256.has(digest)) {
            continue;
          }
        }
        hits.push({ file: relPath, line: idx + 1, pattern: name });
      }
    }
  }
  return hits;
}

async function collectFiles(dir: string, rootDir: string, extraIgnoreDirs: Set<string>): Promise<string[]> {
  const files: string[] = [];
  if (!existsSync(dir)) return files;

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || extraIgnoreDirs.has(entry.name)) continue;
        if (rel === 'docs/.astro' || rel === 'docs/dist' || rel === 'demo-runs/usb-c-breakout') continue;
        await walk(abs);
      } else if (entry.isFile()) {
        const st = await lstat(abs);
        if (st.size > 10 * 1024 * 1024) continue;
        files.push(abs);
      }
    }
  }

  await walk(dir);
  return files;
}

export async function scanSecretsInDirectory(
  targetDir: string,
  options: { rootDir?: string; strict?: boolean; extraIgnoreDirs?: string[] } = {},
): Promise<SecretScanHit[]> {
  const rootDir = options.rootDir ?? targetDir;
  const strict = options.strict ?? false;
  const extraIgnore = new Set(options.extraIgnoreDirs ?? []);
  const files = await collectFiles(targetDir, rootDir, extraIgnore);
  const hits: SecretScanHit[] = [];

  for (const abs of files) {
    const rel = path.relative(rootDir, abs).split(path.sep).join('/');
    let text: string;
    try {
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }
    const isUnitTest = !strict && (rel.startsWith('test/') || rel.includes('/test/')) && rel.endsWith('.test.ts');
    const patterns = strict
      ? CANDIDATE_SECRET_PATTERNS
      : [{ name: 'AC-4.1 sk- key', regex: AC_4_1_SECRET_PATTERN }];
    hits.push(...findPatternHitsInText(rel, text, isUnitTest, patterns));
  }
  return hits;
}

export async function promoteEvidence(opts: {
  repoRoot: string;
  stagingDir: string;
  provider: ProviderName;
  passedAcIds: string[];
}): Promise<{ promoted: Record<string, string>; hits: SecretScanHit[] }> {
  const promoted: Record<string, string> = {};

  for (const acId of opts.passedAcIds) {
    const slug = acId.toLowerCase();
    const candidateDir = path.join(opts.stagingDir, opts.provider, slug);
    const transcriptSrc = path.join(candidateDir, 'transcript.jsonl');
    const summarySrc = path.join(candidateDir, 'summary.md');
    if (!existsSync(transcriptSrc) || !existsSync(summarySrc)) {
      continue;
    }

    // AC-4.1 independent re-check BEFORE touching demo-runs/
    const hits = await scanSecretsInDirectory(candidateDir, { rootDir: opts.stagingDir, strict: true });
    if (hits.length > 0) {
      return { promoted: {}, hits };
    }

    const destRel = `demo-runs/${slug}`;
    const destDir = path.join(opts.repoRoot, 'demo-runs', slug);
    await rm(destDir, { recursive: true, force: true });
    await mkdir(destDir, { recursive: true });
    await copyFile(transcriptSrc, path.join(destDir, 'transcript.jsonl'));
    await copyFile(summarySrc, path.join(destDir, 'summary.md'));
    promoted[acId] = destRel;
  }

  return { promoted, hits: [] };
}

export function renderBadgesMarkdown(status: StatusJson): string {
  const badgeColor = (s: ProviderStatus): string => {
    if (s === 'passed') return '2ea44f';
    if (s === 'partial') return 'd29922';
    if (s === 'failed') return 'd73a49';
    return '6e7681';
  };
  const labelFor = (s: ProviderStatus): string => s.replace('_', '%20');

  const lines = ['| Provider | Status | Model | Last Run | Last Green | Flake Rate |', '| --- | --- | --- | --- | --- | --- |'];
  for (const provider of ['openai', 'anthropic'] as const) {
    const entry = status.providers[provider];
    const badge = `![${provider} ${entry.status}](https://img.shields.io/badge/${provider}-${labelFor(entry.status)}-${badgeColor(entry.status)})`;
    lines.push(
      `| ${provider} | ${badge} | \`${entry.model}\` | ${entry.lastRunAt ?? 'never'} | ${entry.lastGreenAt ?? 'never'} | ${(entry.flakeRate * 100).toFixed(1)}% |`,
    );
  }
  return lines.join('\n');
}

export async function readStatusJson(filePath: string): Promise<StatusJson> {
  const raw = await readFile(filePath, 'utf8');
  return JSON.parse(raw) as StatusJson;
}

export async function writeStatusJson(filePath: string, status: StatusJson): Promise<void> {
  await writeFile(filePath, JSON.stringify(status, null, 2) + '\n', 'utf8');
}
