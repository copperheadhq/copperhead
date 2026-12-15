import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';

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
  if (!testTitle) {
    return `(?:${suitePrefix}|safety net)`;
  }
  return `(?:${suitePrefix}|safety net).*${escapeRegex(testTitle)}`;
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

// Share the word-boundary rule with src/util/redact.ts so ordinary PCB vocabulary
// such as "solder-mask-defined" or "task-description_..." is not misclassified as a key,
// while standalone keys and digit-bearing glued keys (e.g. "vsk-...1...") are still caught.
export const AC_4_1_SECRET_PATTERN =
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}|sk-(?=[A-Za-z_-]*[0-9])[A-Za-z0-9_-]{20,}/g;

const CANDIDATE_SECRET_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'AC-4.1 sk- key', regex: AC_4_1_SECRET_PATTERN },
  { name: 'Bearer token', regex: /Bearer\s+[A-Za-z0-9._+/=-]{16,}/gi },
  { name: 'npm token', regex: /npm_[A-Za-z0-9-]{36,}/g },
  { name: 'GitHub token', regex: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { name: 'GitHub PAT', regex: /github_pat_[A-Za-z0-9_]{22,}/g },
  { name: 'Google API key', regex: /AIza[A-Za-z0-9_-]{20,}/g },
  { name: 'Groq API key', regex: /gsk_[A-Za-z0-9]{20,}/g },
];

export function providerDefaultModel(provider: ProviderName): string {
  return provider === 'openai' ? 'gpt-5' : 'claude';
}

export function providerApiKeyEnv(provider: ProviderName): string {
  return provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
}

export function extractAcId(title: string): string | null {
  const match = /\b(AC-(?:3|4)\.\d+)\b/i.exec(title.trim());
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

  if (!leg.keyPresent) {
    providerSummary.status = 'not_run';
    // Do not fabricate a lastRunAt timestamp when no run actually occurred.
    for (const criterion of Object.values(next.criteria)) {
      const entry = criterion.providers[leg.provider] ?? defaultCriterionProvider();
      entry.status = 'not_run';
      delete entry.note;
      criterion.providers[leg.provider] = entry;
    }
    next.providers[leg.provider] = providerSummary;
    return next;
  }

  providerSummary.lastRunAt = leg.timestamp;

  // Record any new AC IDs (such as AC-4.1) instead of silently dropping them.
  for (const acId of Object.keys(leg.criteria)) {
    if (!next.criteria[acId]) {
      next.criteria[acId] = {
        title: acId,
        providers: {
          openai: defaultCriterionProvider(),
          anthropic: defaultCriterionProvider(),
        },
      };
    }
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
  patterns: { name: string; regex: RegExp }[],
): SecretScanHit[] {
  const hits: SecretScanHit[] = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!;
    for (const { name, regex } of patterns) {
      const re = new RegExp(regex.source, regex.flags);
      if (re.test(lineText)) {
        hits.push({ file: relPath, line: idx + 1, pattern: name });
      }
    }
  }
  return hits;
}

function isExcludedUnitTestFile(relPosixPath: string): boolean {
  return /^test\/.*\.test\.ts$/i.test(relPosixPath);
}

async function collectFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  if (!existsSync(dir)) return files;

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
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
  options: { rootDir?: string; strict?: boolean } = {},
): Promise<SecretScanHit[]> {
  const rootDir = options.rootDir ?? targetDir;
  const strict = options.strict ?? false;
  const files = await collectFiles(targetDir);
  const hits: SecretScanHit[] = [];

  for (const abs of files) {
    const rel = path.relative(rootDir, abs).split(path.sep).join('/');
    if (!strict && isExcludedUnitTestFile(rel)) continue;
    let text: string;
    try {
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }
    const patterns = strict
      ? CANDIDATE_SECRET_PATTERNS
      : [{ name: 'AC-4.1 sk- key', regex: AC_4_1_SECRET_PATTERN }];
    hits.push(...findPatternHitsInText(rel, text, patterns));
  }
  return hits;
}

/**
 * Scan every git-tracked file in the repository (including manual-tests/ and .copperhead/,
 * while naturally skipping gitignored files like .env and .copperhead/runs/), plus any
 * untracked candidate paths passed explicitly (e.g. newly promoted demo-runs/ files).
 * Synthetic unit-test files under test/**\/*.test.ts are excluded by path so redaction
 * unit tests can exercise literal secret patterns without brittle hash lists.
 */
export async function scanRepoTrackedSecrets(
  repoRoot: string,
  extraCandidatePaths: string[] = [],
): Promise<SecretScanHit[]> {
  const res = await execa('git', ['ls-files', '-z'], { cwd: repoRoot, reject: false });
  const trackedRelPaths =
    res.exitCode === 0 && res.stdout
      ? res.stdout.split('\0').filter(Boolean)
      : [];

  const fileSet = new Set<string>(trackedRelPaths);
  for (const candidate of extraCandidatePaths) {
    const abs = path.resolve(repoRoot, candidate);
    if (!existsSync(abs)) continue;
    const st = await lstat(abs);
    if (st.isDirectory()) {
      for (const f of await collectFiles(abs)) {
        fileSet.add(path.relative(repoRoot, f).split(path.sep).join('/'));
      }
    } else if (st.isFile()) {
      fileSet.add(path.relative(repoRoot, abs).split(path.sep).join('/'));
    }
  }

  const hits: SecretScanHit[] = [];
  for (const relRaw of [...fileSet].sort()) {
    const rel = relRaw.split(path.sep).join('/');
    if (isExcludedUnitTestFile(rel)) continue;
    const abs = path.join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    let text: string;
    try {
      const st = await lstat(abs);
      if (!st.isFile() || st.size > 10 * 1024 * 1024) continue;
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }
    hits.push(
      ...findPatternHitsInText(rel, text, [{ name: 'AC-4.1 sk- key', regex: AC_4_1_SECRET_PATTERN }]),
    );
  }

  return hits;
}

export function isProviderErrorSummary(summaryText: string): boolean {
  return /^-\s*\*\*Exit path:\*\*\s*provider-error\b/im.test(summaryText);
}

export async function promoteEvidence(opts: {
  repoRoot: string;
  stagingDir: string;
  provider: ProviderName;
  passedAcIds: string[];
}): Promise<{ promoted: Record<string, string>; hits: SecretScanHit[]; blockedReasons: string[] }> {
  const promoted: Record<string, string> = {};
  const blockedReasons: string[] = [];

  for (const acId of opts.passedAcIds) {
    const slug = acId.toLowerCase();
    const candidateDir = path.join(opts.stagingDir, opts.provider, slug);
    const transcriptSrc = path.join(candidateDir, 'transcript.jsonl');
    const summarySrc = path.join(candidateDir, 'summary.md');
    if (!existsSync(transcriptSrc) || !existsSync(summarySrc)) {
      continue;
    }

    const summaryText = await readFile(summarySrc, 'utf8');
    if (isProviderErrorSummary(summaryText)) {
      blockedReasons.push(
        `Refusing to promote ${opts.provider}/${slug}: summary Exit path is provider-error`,
      );
      continue;
    }

    // AC-4.1 independent re-check BEFORE touching demo-runs/
    const hits = await scanSecretsInDirectory(candidateDir, { rootDir: opts.stagingDir, strict: true });
    if (hits.length > 0) {
      return { promoted: {}, hits, blockedReasons };
    }

    const destRel = `demo-runs/${slug}/${opts.provider}`;
    const destDir = path.join(opts.repoRoot, 'demo-runs', slug, opts.provider);
    await rm(destDir, { recursive: true, force: true });
    await mkdir(destDir, { recursive: true });
    await copyFile(transcriptSrc, path.join(destDir, 'transcript.jsonl'));
    await copyFile(summarySrc, path.join(destDir, 'summary.md'));
    promoted[acId] = destRel;
  }

  return { promoted, hits: [], blockedReasons };
}

export function renderBadgesMarkdown(status: StatusJson): string {
  const badgeColor = (s: ProviderStatus): string => {
    if (s === 'passed') return '2ea44f';
    if (s === 'partial') return 'd29922';
    if (s === 'failed') return 'd73a49';
    return '6e7681';
  };
  const labelFor = (s: ProviderStatus): string => s.replace('_', '%20');

  const lines = [
    '| Provider | Status | Model | Last Run | Last Green | Flake Rate |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const provider of ['openai', 'anthropic'] as const) {
    const entry = status.providers[provider];
    const badge = `![${provider} ${entry.status}](https://img.shields.io/badge/${provider}-${labelFor(entry.status)}-${badgeColor(entry.status)})`;
    lines.push(
      `| ${provider} | ${badge} | \`${entry.model}\` | ${entry.lastRunAt ?? 'never'} | ${entry.lastGreenAt ?? 'never'} | ${(entry.flakeRate * 100).toFixed(1)}% |`,
    );
  }
  return lines.join('\n');
}

export function renderReadmeLiveAcceptanceSection(status: StatusJson): string {
  const providerBadges = (['openai', 'anthropic'] as const)
    .map((p) => {
      const s = status.providers[p].status;
      const color = s === 'passed' ? '2ea44f' : s === 'partial' ? 'd29922' : s === 'failed' ? 'd73a49' : '6e7681';
      return `![${p} ${s}](https://img.shields.io/badge/${p}-${s.replace('_', '%20')}-${color})`;
    })
    .join(' ');

  const rows = [
    '| Criterion | Description | OpenAI | Anthropic |',
    '| --- | --- | --- | --- |',
  ];

  for (const [acId, crit] of Object.entries(status.criteria)) {
    const cellFor = (p: ProviderName): string => {
      const entry = crit.providers[p];
      if (!entry) return '`not_run`';
      if (entry.evidenceDir && entry.status === 'passed') {
        return `[\`passed\`](${entry.evidenceDir}/summary.md)`;
      }
      return `\`${entry.status}\``;
    };
    rows.push(`| ${acId} | ${crit.title} | ${cellFor('openai')} | ${cellFor('anthropic')} |`);
  }

  return [
    `### Live acceptance status`,
    ``,
    `${providerBadges}`,
    ``,
    renderBadgesMarkdown(status),
    ``,
    ...rows,
  ].join('\n');
}

export function updateReadmeMarkers(readmeText: string, generatedBlock: string): string {
  const begin = '<!-- live-acceptance:begin -->';
  const end = '<!-- live-acceptance:end -->';
  const startIdx = readmeText.indexOf(begin);
  const endIdx = readmeText.indexOf(end);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    throw new Error('README.md is missing <!-- live-acceptance:begin --> / <!-- live-acceptance:end --> markers');
  }
  const before = readmeText.slice(0, startIdx + begin.length);
  const after = readmeText.slice(endIdx);
  return `${before}\n${generatedBlock}\n${after}`;
}

export async function readStatusJson(filePath: string): Promise<StatusJson> {
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<StatusJson> | null;
  if (!parsed || typeof parsed !== 'object' || !parsed.providers || !parsed.criteria) {
    throw new Error(`Invalid status.json at ${filePath}: missing required "providers" or "criteria" object`);
  }
  return parsed as StatusJson;
}

export async function writeStatusJson(filePath: string, status: StatusJson): Promise<void> {
  await writeFile(filePath, JSON.stringify(status, null, 2) + '\n', 'utf8');
}
