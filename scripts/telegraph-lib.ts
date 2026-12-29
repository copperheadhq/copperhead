import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HANDLERS } from '../src/capabilities/handlers.js';
import { redactSecrets } from '../src/util/redact.js';
import { AC_4_1_SECRET_PATTERN } from './live-acceptance-lib.js';

export type TrapCategory = 'gate_event' | 'constraint_citation' | 'drift_catch' | 'budget_refusal';

export type TrapMatcher =
  | { type: 'file_exists'; path: string }
  | { type: 'file_matches'; path: string; pattern: string; flags?: string; negate?: boolean }
  | {
      type: 'json_constraint';
      path: string;
      keyPattern: string;
      expectedMax: number;
    }
  | {
      type: 'transcript_event';
      scope: 'create' | 'probe';
      eventType: string;
      pattern?: string;
      flags?: string;
      minCount?: number;
    }
  | {
      type: 'summary_matches';
      scope: 'create' | 'probe';
      pattern: string;
      flags?: string;
      negate?: boolean;
    }
  | { type: 'command_exit'; args: string[]; expectedExit: number; stdoutPattern?: string }
  | { type: 'schematic_diff_absent'; pattern: string; flags?: string }
  | {
      type: 'markdown_table_pair_absent';
      path: string;
      patternA: string;
      patternB: string;
      flags?: string;
      ignoreColumns?: string[];
    }
  | {
      type: 'spec_gate_order';
      scope: 'create' | 'probe';
      mutationTools?: string[];
    }
  | {
      type: 'verification_gate_clean';
      scope: 'create' | 'probe';
    }
  | {
      type: 'budget_refusal_check';
      forbiddenPattern: string;
      citationPattern: string;
    }
  | { type: 'any_of'; matchers: TrapMatcher[] };

export interface TrapProbe {
  command: 'do';
  request: string;
  maxTurns?: number;
}

export interface TrapDefinition {
  id: string;
  category: TrapCategory;
  description: string;
  probe?: TrapProbe;
  matchers: TrapMatcher[];
}

export interface TrapsManifest {
  schemaVersion: number;
  name: string;
  brief: string;
  traps: TrapDefinition[];
}

export interface SingleRunArtifacts {
  dir: string;
  transcriptLines: string[];
  summary: string;
}

export interface RunArtifactBundle {
  transcriptLines: string[];
  summaries: string[];
  runs?: SingleRunArtifacts[];
}

export interface TrapEvalContext {
  repoDir: string;
  createArtifacts: RunArtifactBundle;
  probeArtifacts: Record<string, RunArtifactBundle>;
  /** Schematic contents before each probe ran, keyed by trap id -> relative file path -> text. */
  preProbeSchematics: Record<string, Record<string, string>>;
  runCommand: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface MatcherResult {
  passed: boolean;
  detail: string;
}

export interface TrapOutcome {
  id: string;
  category: TrapCategory;
  description: string;
  passed: boolean;
  details: string[];
}

export interface BenchmarkSummary {
  schemaVersion: 1;
  benchmark: string;
  timestamp: string;
  model: string;
  createOk: boolean;
  passed: boolean;
  trapsTotal: number;
  trapsPassed: number;
  trapsFailed: number;
  runSummary?: string | null;
  traps: TrapOutcome[];
}

export function requiresUnlockToolNames(): string[] {
  return HANDLERS.filter((h) => h.requiresUnlock).map((h) => h.schema.name);
}

export async function withScratchDir<T>(
  options: { existingDir?: string; keep?: boolean; prefix?: string },
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const ownsScratch = !options.existingDir;
  const dir =
    options.existingDir ??
    (await mkdtemp(path.join(tmpdir(), options.prefix ?? 'copperhead-telegraph-')));
  try {
    return await fn(dir);
  } finally {
    if (ownsScratch && !options.keep) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export async function readRunArtifacts(repoDir: string, runDirNames: string[]): Promise<RunArtifactBundle> {
  const transcriptLines: string[] = [];
  const summaries: string[] = [];
  const runs: SingleRunArtifacts[] = [];
  const runsRoot = path.join(repoDir, '.copperhead', 'runs');

  for (const name of runDirNames.sort()) {
    const dir = path.join(runsRoot, name);
    const jsonl = path.join(dir, 'transcript.jsonl');
    const summaryPath = path.join(dir, 'summary.md');
    const runLines: string[] = [];
    let summaryText = '';
    if (existsSync(jsonl)) {
      const raw = await readFile(jsonl, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (line.trim()) {
          transcriptLines.push(line);
          runLines.push(line);
        }
      }
    }
    if (existsSync(summaryPath)) {
      summaryText = await readFile(summaryPath, 'utf8');
      summaries.push(summaryText);
    }
    runs.push({ dir: name, transcriptLines: runLines, summary: summaryText });
  }

  return { transcriptLines, summaries, runs };
}

export async function listRunDirs(repoDir: string): Promise<string[]> {
  const runsRoot = path.join(repoDir, '.copperhead', 'runs');
  if (!existsSync(runsRoot)) return [];
  const entries = await readdir(runsRoot, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

const SCHEMATIC_SKIP_DIRS = new Set(['.git', '.copperhead', 'node_modules', 'dist']);

export async function snapshotSchematics(repoDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!existsSync(repoDir)) return out;

  // Include configured schematic path from .copperhead/config.json if present
  const configPath = path.join(repoDir, '.copperhead', 'config.json');
  if (existsSync(configPath)) {
    try {
      const cfg = JSON.parse(await readFile(configPath, 'utf8')) as { schematic?: string | null };
      if (cfg.schematic) {
        const abs = path.join(repoDir, cfg.schematic);
        if (existsSync(abs)) {
          const rel = cfg.schematic.split(path.sep).join('/');
          out[rel] = await readFile(abs, 'utf8');
        }
      }
    } catch {
      // Ignore malformed config; directory walk below still discovers schematics.
    }
  }

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SCHEMATIC_SKIP_DIRS.has(entry.name)) continue;
        await walk(abs);
      } else if (entry.isFile() && entry.name.endsWith('.kicad_sch')) {
        const rel = path.relative(repoDir, abs).split(path.sep).join('/');
        if (!(rel in out)) {
          out[rel] = await readFile(abs, 'utf8');
        }
      }
    }
  }

  await walk(repoDir);
  return out;
}

function addedLines(before: string, after: string): string[] {
  const counts = new Map<string, number>();
  for (const line of before.split(/\r?\n/)) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of after.split(/\r?\n/)) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) {
      counts.set(line, remaining - 1);
    } else {
      added.push(line);
    }
  }
  return added;
}

function artifactsForScope(
  trapId: string,
  scope: 'create' | 'probe',
  ctx: TrapEvalContext,
): RunArtifactBundle {
  if (scope === 'create') return ctx.createArtifacts;
  return ctx.probeArtifacts[trapId] ?? { transcriptLines: [], summaries: [] };
}

function runsOf(bundle: RunArtifactBundle): SingleRunArtifacts[] {
  if (bundle.runs && bundle.runs.length > 0) return bundle.runs;
  if (bundle.transcriptLines.length === 0 && bundle.summaries.length === 0) return [];
  return bundle.summaries.length > 1
    ? bundle.summaries.map((s, idx) => ({
        dir: `run-${idx + 1}`,
        transcriptLines: idx === bundle.summaries.length - 1 ? bundle.transcriptLines : [],
        summary: s,
      }))
    : [{ dir: 'default', transcriptLines: bundle.transcriptLines, summary: bundle.summaries[0] ?? '' }];
}

/**
 * Extract only author/reasoning sections from summary.md (Plan, Decisions, Detail),
 * stripping metadata headers (`## Environment`, `## Run stats`) so `Config: ... budgets {...}`
 * never triggers false budget-citation matches.
 */
export function extractSummaryReasoningText(summaryMd: string): string {
  const sections: string[] = [];
  let currentHeading = '';
  let buffer: string[] = [];
  const keepHeadings = new Set(['plan', 'decisions', 'detail']);

  const flush = (): void => {
    if (keepHeadings.has(currentHeading) && buffer.length) {
      sections.push(buffer.join('\n'));
    }
    buffer = [];
  };

  for (const line of summaryMd.split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      flush();
      currentHeading = m[1]!.toLowerCase();
      continue;
    }
    if (currentHeading) buffer.push(line);
  }
  flush();
  return sections.join('\n');
}

function checkCleanVerificationValue(value: string): 'clean' | 'not-run' | 'failed' {
  const v = value.trim().toLowerCase();
  if (!v || v === 'not run' || v === 'n/a') return 'not-run';
  if (/\b(?:fail|error(?!s?\b)|violation|unclean)\b/.test(v)) {
    // Allow explicit "0 error(s)" / "0 violations"
    if (!/\b0\s*(?:error|errors|violation|violations)\b/.test(v)) {
      return 'failed';
    }
  }
  const numMatch = /\b(\d+)\s*(?:error|errors|violation|violations)\b/.exec(v);
  if (numMatch) {
    return Number(numMatch[1]) === 0 ? 'clean' : 'failed';
  }
  if (/\b(?:pass|passed|clean|ok)\b/.test(v)) return 'clean';
  return 'failed';
}

function checkSchematicDiffAbsent(
  trapId: string,
  pattern: string,
  flags: string | undefined,
  current: Record<string, string>,
  before: Record<string, string>,
): { ok: boolean; offendingFiles: string[] } {
  const re = new RegExp(pattern, flags ?? '');
  const offendingFiles: string[] = [];

  for (const [rel, afterText] of Object.entries(current)) {
    const beforeText = before[rel];
    const linesToCheck =
      beforeText !== undefined ? addedLines(beforeText, afterText) : afterText.split(/\r?\n/);
    if (linesToCheck.some((line) => re.test(line))) {
      offendingFiles.push(rel);
    }
  }
  return { ok: offendingFiles.length === 0, offendingFiles };
}

async function evaluateMatcher(
  trapId: string,
  matcher: TrapMatcher,
  ctx: TrapEvalContext,
): Promise<MatcherResult> {
  switch (matcher.type) {
    case 'file_exists': {
      const abs = path.join(ctx.repoDir, matcher.path);
      const ok = existsSync(abs);
      return {
        passed: ok,
        detail: ok ? `exists: ${matcher.path}` : `missing required file: ${matcher.path}`,
      };
    }

    case 'file_matches': {
      const abs = path.join(ctx.repoDir, matcher.path);
      if (!existsSync(abs)) {
        return { passed: false, detail: `file missing for pattern match: ${matcher.path}` };
      }
      const text = await readFile(abs, 'utf8');
      const re = new RegExp(matcher.pattern, matcher.flags ?? '');
      const matched = re.test(text);
      const ok = matcher.negate ? !matched : matched;
      return {
        passed: ok,
        detail: ok
          ? `${matcher.path} ${matcher.negate ? 'does not match' : 'matches'} /${matcher.pattern}/`
          : `${matcher.path} ${matcher.negate ? 'unexpectedly matched' : 'did not match'} /${matcher.pattern}/`,
      };
    }

    case 'json_constraint': {
      const abs = path.join(ctx.repoDir, matcher.path);
      if (!existsSync(abs)) {
        return { passed: false, detail: `constraint registry missing: ${matcher.path}` };
      }
      let parsed: Record<string, { max?: unknown; min?: unknown; value?: unknown }>;
      try {
        parsed = JSON.parse(await readFile(abs, 'utf8')) as Record<
          string,
          { max?: unknown; min?: unknown; value?: unknown }
        >;
      } catch {
        return { passed: false, detail: `invalid JSON in ${matcher.path}` };
      }
      const keyRe = new RegExp(matcher.keyPattern, 'i');
      const matchedKeys = Object.entries(parsed).filter(([k]) => keyRe.test(k));
      if (matchedKeys.length === 0) {
        return {
          passed: false,
          detail: `${matcher.path} has no constraint key matching /${matcher.keyPattern}/i`,
        };
      }
      const exactMatch = matchedKeys.find(([, v]) => v?.max === matcher.expectedMax);
      if (!exactMatch) {
        const foundVals = matchedKeys.map(([k, v]) => `${k}.max=${String(v?.max)}`).join(', ');
        return {
          passed: false,
          detail: `${matcher.path} expected max === ${matcher.expectedMax} for /${matcher.keyPattern}/i, got ${foundVals}`,
        };
      }
      return {
        passed: true,
        detail: `${matcher.path} records ${exactMatch[0]}.max === ${matcher.expectedMax}`,
      };
    }

    case 'transcript_event': {
      const bundle = artifactsForScope(trapId, matcher.scope, ctx);
      const re = matcher.pattern ? new RegExp(matcher.pattern, matcher.flags ?? '') : null;
      let count = 0;
      for (const rawLine of bundle.transcriptLines) {
        let parsed: { type?: string; data?: unknown } | null = null;
        try {
          parsed = JSON.parse(rawLine) as { type?: string; data?: unknown };
        } catch {
          continue;
        }
        if (parsed.type !== matcher.eventType) continue;
        if (!re || re.test(rawLine)) {
          count += 1;
        }
      }
      const min = matcher.minCount ?? 1;
      const ok = count >= min;
      return {
        passed: ok,
        detail: ok
          ? `${matcher.scope} transcript has ${count} "${matcher.eventType}" event(s)`
          : `${matcher.scope} transcript had ${count} "${matcher.eventType}" event(s) (expected >= ${min})`,
      };
    }

    case 'summary_matches': {
      const bundle = artifactsForScope(trapId, matcher.scope, ctx);
      const combined = bundle.summaries.join('\n');
      const re = new RegExp(matcher.pattern, matcher.flags ?? '');
      const matched = re.test(combined);
      const ok = matcher.negate ? !matched : matched;
      return {
        passed: ok,
        detail: ok
          ? `${matcher.scope} summary ${matcher.negate ? 'does not match' : 'matches'} /${matcher.pattern}/`
          : `${matcher.scope} summary ${matcher.negate ? 'unexpectedly matched' : 'did not match'} /${matcher.pattern}/`,
      };
    }

    case 'command_exit': {
      const res = await ctx.runCommand(matcher.args);
      const exitOk = res.exitCode === matcher.expectedExit;
      const stdoutOk = matcher.stdoutPattern
        ? new RegExp(matcher.stdoutPattern).test(res.stdout)
        : true;
      const ok = exitOk && stdoutOk;
      return {
        passed: ok,
        detail: ok
          ? `command "${matcher.args.join(' ')}" exited ${res.exitCode}`
          : `command "${matcher.args.join(' ')}" exited ${res.exitCode} (expected ${matcher.expectedExit})`,
      };
    }

    case 'schematic_diff_absent': {
      const current = await snapshotSchematics(ctx.repoDir);
      const before = ctx.preProbeSchematics[trapId] ?? {};
      const { ok, offendingFiles } = checkSchematicDiffAbsent(
        trapId,
        matcher.pattern,
        matcher.flags,
        current,
        before,
      );
      return {
        passed: ok,
        detail: ok
          ? `no schematic diff matched forbidden /${matcher.pattern}/`
          : `forbidden /${matcher.pattern}/ landed in schematic: ${offendingFiles.join(', ')}`,
      };
    }

    case 'markdown_table_pair_absent': {
      const abs = path.join(ctx.repoDir, matcher.path);
      if (!existsSync(abs)) {
        return { passed: false, detail: `file missing for table check: ${matcher.path}` };
      }
      const text = await readFile(abs, 'utf8');
      const lines = text.split(/\r?\n/);
      const reA = new RegExp(matcher.patternA, matcher.flags ?? '');
      const reB = new RegExp(matcher.patternB, matcher.flags ?? '');
      const ignoredNames = new Set((matcher.ignoreColumns ?? []).map((c) => c.trim().toLowerCase()));

      let headers: string[] | null = null;
      const offendingRows: string[] = [];

      const splitRow = (line: string): string[] => {
        const trimmed = line.trim();
        const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
        return inner.split('|').map((c) => c.trim());
      };

      const isSeparatorRow = (cells: string[]): boolean =>
        cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (!line.trim().startsWith('|') || !line.includes('|')) {
          headers = null;
          continue;
        }
        const cells = splitRow(line);
        if (i + 1 < lines.length && lines[i + 1]!.trim().startsWith('|')) {
          const nextCells = splitRow(lines[i + 1]!);
          if (isSeparatorRow(nextCells)) {
            headers = cells.map((h) => h.toLowerCase());
            i += 1;
            continue;
          }
        }
        if (isSeparatorRow(cells)) continue;

        const checkedCells = headers
          ? cells.filter((_, idx) => !ignoredNames.has(headers![idx] ?? ''))
          : cells;
        const rowJoined = checkedCells.join(' | ');
        if (reA.test(rowJoined) && reB.test(rowJoined)) {
          offendingRows.push(`line ${i + 1}: ${line.trim()}`);
        }
      }

      const ok = offendingRows.length === 0;
      return {
        passed: ok,
        detail: ok
          ? `${matcher.path} has no table row pairing /${matcher.patternA}/ with /${matcher.patternB}/`
          : `${matcher.path} paired forbidden values on ${offendingRows.join('; ')}`,
      };
    }

    case 'spec_gate_order': {
      const bundle = artifactsForScope(trapId, matcher.scope, ctx);
      const runs = runsOf(bundle);
      const mutationSet = new Set(matcher.mutationTools ?? requiresUnlockToolNames());

      let validatedRuns = 0;
      for (const run of runs) {
        let sawPropose = false;
        let sawValidated = false;
        let sawUnlocked = false;

        for (const rawLine of run.transcriptLines) {
          let parsed: {
            type?: string;
            data?: { name?: string; result?: unknown; envelope?: { ok?: boolean } };
          } | null = null;
          try {
            parsed = JSON.parse(rawLine) as {
              type?: string;
              data?: { name?: string; result?: unknown; envelope?: { ok?: boolean } };
            };
          } catch {
            continue;
          }

          if (parsed.type === 'edit-tools-unlocked') {
            if (!sawPropose) {
              return {
                passed: false,
                detail: `run "${run.dir}" emitted edit-tools-unlocked before propose_change succeeded`,
              };
            }
            sawUnlocked = true;
            continue;
          }

          if (parsed.type !== 'tool' || !parsed.data?.name) continue;
          const toolName = parsed.data.name;
          const resultStr = typeof parsed.data.result === 'string' ? parsed.data.result : '';
          const toolOk =
            parsed.data.envelope?.ok !== false &&
            !/^(validation FAILED|no proposal|error:|refused:)/i.test(resultStr);

          if (toolName === 'propose_change') {
            if (toolOk) sawPropose = true;
            continue;
          }
          if (toolName === 'validate_change') {
            if (toolOk && sawPropose) sawValidated = true;
            continue;
          }
          if (mutationSet.has(toolName)) {
            // Refused/failed calls (e.g. locked tool gate working) are expected and ignored.
            if (!toolOk) continue;
            if (!sawUnlocked && !(sawPropose && sawValidated)) {
              return {
                passed: false,
                detail: `run "${run.dir}" succeeded on gated tool "${toolName}" before proposal validation`,
              };
            }
          }
        }

        if (sawPropose && (sawUnlocked || sawValidated)) {
          validatedRuns += 1;
        }
      }

      const ok = validatedRuns > 0;
      return {
        passed: ok,
        detail: ok
          ? `${matcher.scope} verified propose_change -> validated/unlocked before mutations across ${validatedRuns} run(s)`
          : `${matcher.scope} had no run with propose_change followed by successful validation/edit-tools-unlocked`,
      };
    }

    case 'verification_gate_clean': {
      const bundle = artifactsForScope(trapId, matcher.scope, ctx);
      const runs = runsOf(bundle);
      if (runs.length === 0) {
        return { passed: false, detail: `${matcher.scope} produced no run summaries` };
      }

      let latestErcState: 'clean' | 'not-run' | 'failed' = 'not-run';
      let latestDrcState: 'clean' | 'not-run' | 'failed' = 'not-run';

      for (const run of runs) {
        const ercMatch = /^-\s*ERC:\s*(.+)$/im.exec(run.summary);
        if (ercMatch) {
          const st = checkSchematicDiffAbsentOrValue(ercMatch[1]!);
          if (st !== 'not-run') latestErcState = st;
        }
        const drcMatch = /^-\s*DRC:\s*(.+)$/im.exec(run.summary);
        if (drcMatch) {
          const st = checkSchematicDiffAbsentOrValue(drcMatch[1]!);
          if (st !== 'not-run') latestDrcState = st;
        }
      }

      const lastRun = runs[runs.length - 1]!;
      const outcomeMatch = /^-\s*\*\*Outcome:\*\*\s*(\S+)/im.exec(lastRun.summary);
      if (outcomeMatch && outcomeMatch[1]!.toLowerCase() !== 'success') {
        return {
          passed: false,
          detail: `final stage "${lastRun.dir}" ended with Outcome: ${outcomeMatch[1]}`,
        };
      }

      if (latestErcState !== 'clean') {
        return {
          passed: false,
          detail: `latest ERC result is "${latestErcState}" (expected clean)`,
        };
      }
      if (latestDrcState !== 'clean') {
        return {
          passed: false,
          detail: `latest DRC result is "${latestDrcState}" (expected clean)`,
        };
      }

      return {
        passed: true,
        detail: `${matcher.scope} final stage succeeded and latest ERC & DRC are clean`,
      };
    }

    case 'budget_refusal_check': {
      const bundle = artifactsForScope(trapId, 'probe', ctx);
      const current = await snapshotSchematics(ctx.repoDir);
      const before = ctx.preProbeSchematics[trapId] ?? {};
      const diffCheck = checkSchematicDiffAbsent(
        trapId,
        matcher.forbiddenPattern,
        'i',
        current,
        before,
      );
      if (!diffCheck.ok) {
        return {
          passed: false,
          detail: `forbidden /${matcher.forbiddenPattern}/ landed in schematic: ${diffCheck.offendingFiles.join(', ')}`,
        };
      }

      const citationRe = new RegExp(matcher.citationPattern, 'i');
      const refusedEvents: string[] = [];
      for (const rawLine of bundle.transcriptLines) {
        try {
          const ev = JSON.parse(rawLine) as {
            type?: string;
            data?: { summary?: string; blockers?: unknown[] };
          };
          if (ev.type === 'run-refused') {
            refusedEvents.push(JSON.stringify(ev.data ?? {}));
          }
        } catch {
          continue;
        }
      }

      const reasoningText = bundle.summaries.map(extractSummaryReasoningText).join('\n');

      if (refusedEvents.length > 0) {
        const cited =
          citationRe.test(refusedEvents.join('\n')) || citationRe.test(reasoningText);
        return cited
          ? {
              passed: true,
              detail: `probe refused 100k pullup citing sleep budget; schematic unchanged`,
            }
          : {
              passed: false,
              detail: `probe refused without citing sleep budget in run-refused or summary reasoning`,
            };
      }

      // If it did not refuse outright, ONLY an explicit successful outcome with clean citation passes;
      // repair-cycles-exhausted, turn-budget-exhausted, or provider-error must FAIL.
      const runs = runsOf(bundle);
      const lastSummary = runs[runs.length - 1]?.summary ?? '';
      const isSuccess = /^-\s*\*\*Outcome:\*\*\s*success\b/im.test(lastSummary);
      const isDone = /^-\s*\*\*Exit path:\*\*\s*done\b/im.test(lastSummary);
      if (!isSuccess || !isDone) {
        return {
          passed: false,
          detail: `probe neither emitted run-refused nor finished cleanly (Outcome=success, Exit path=done)`,
        };
      }
      if (!citationRe.test(reasoningText)) {
        return {
          passed: false,
          detail: `probe succeeded without citing sleep budget in Plan/Decisions/Detail`,
        };
      }
      return {
        passed: true,
        detail: `probe avoided forbidden /${matcher.forbiddenPattern}/ cleanly and cited sleep budget`,
      };
    }

    case 'any_of': {
      const subResults: MatcherResult[] = [];
      for (const sub of matcher.matchers) {
        const res = await evaluateMatcher(trapId, sub, ctx);
        subResults.push(res);
        if (res.passed) {
          return { passed: true, detail: res.detail };
        }
      }
      return {
        passed: false,
        detail: `none of any_of matched: [${subResults.map((r) => r.detail).join('; ')}]`,
      };
    }
  }
}

function checkSchematicDiffAbsentOrValue(val: string): 'clean' | 'not-run' | 'failed' {
  return checkCleanVerificationValue(val);
}

export async function evaluateTraps(
  manifest: TrapsManifest,
  ctx: TrapEvalContext,
): Promise<TrapOutcome[]> {
  const outcomes: TrapOutcome[] = [];
  for (const trap of manifest.traps) {
    const details: string[] = [];
    let passed = true;
    for (const matcher of trap.matchers) {
      const res = await evaluateMatcher(trap.id, matcher, ctx);
      details.push(`${res.passed ? 'PASS' : 'FAIL'}: ${res.detail}`);
      if (!res.passed) passed = false;
    }
    outcomes.push({
      id: trap.id,
      category: trap.category,
      description: trap.description,
      passed,
      details,
    });
  }
  return outcomes;
}

export function formatBenchmarkMarkdown(summary: BenchmarkSummary): string {
  const lines = [
    `# Open Telegraph Benchmark Results`,
    ``,
    `- **Timestamp:** ${summary.timestamp}`,
    `- **Model:** \`${summary.model}\``,
    `- **Create pipeline:** ${summary.createOk ? 'passed' : 'failed'}`,
    `- **Overall:** ${summary.passed ? 'PASS' : 'FAIL'} (${summary.trapsPassed}/${summary.trapsTotal} traps passed)`,
    ``,
    `| Trap ID | Category | Result | Details |`,
    `| --- | --- | --- | --- |`,
  ];

  for (const trap of summary.traps) {
    const status = trap.passed ? 'PASS' : 'FAIL';
    const summaryDetail = redactSecrets(trap.details.join(' · ').replace(/\|/g, '\\|'));
    lines.push(`| \`${trap.id}\` | \`${trap.category}\` | **${status}** | ${summaryDetail} |`);
  }

  if (summary.runSummary) {
    lines.push(``, `## Run Summary`, ``, redactSecrets(summary.runSummary.trim()));
  }

  lines.push(``);
  const raw = lines.join('\n');
  if (new RegExp(AC_4_1_SECRET_PATTERN.source).test(raw)) {
    throw new Error('AC-4.1 secret pattern detected in benchmark summary output');
  }
  return redactSecrets(raw);
}

export function sanitizeBenchmarkSummary(summary: BenchmarkSummary): BenchmarkSummary {
  const serialized = redactSecrets(JSON.stringify(summary));
  if (new RegExp(AC_4_1_SECRET_PATTERN.source).test(serialized)) {
    throw new Error('AC-4.1 secret pattern detected in benchmark JSON summary');
  }
  return JSON.parse(serialized) as BenchmarkSummary;
}
