import path from 'node:path';
import { appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { redactSecrets } from '../util/redact.js';
import type { RunResult } from '../agent/loop.js';
import type { RunStats } from '../agent/transcript.js';
import type { RefusalBlocker } from '../agent/context.js';
import type { ConstraintRegistry } from '../memory/constraints.js';
import {
  createFsSymbolLookup,
  verifySymbolAvailabilityClaims,
  type RecordedConstraintClaim,
  type SymbolContradiction,
  type SymbolLookup,
  type VerifySymbolClaimsOptions,
} from '../agent/recovery.js';

/**
 * Why a stage attempt did not complete the stage (design D2). A pure function of
 * the run result, so the retry policy is testable without a provider: a verified
 * constraint conflict stops the stage for a human, a refusal whose symbol or
 * library absence claim is contradicted by the host retries with the machine
 * contradiction (#197), a spent turn budget retries with more turns, everything
 * else goes to the recovery supervisor as before.
 */
export type AttemptCause = 'constraint-conflict' | 'unverified-refusal' | 'turn-budget-exhausted' | 'other';

/** What `classifyAttempt` reads; `stats` is optional so a bare result still classifies. */
export type ClassifiableRun = Pick<RunResult, 'outcome' | 'exitPath' | 'blockers'> & {
  stats?: Pick<RunStats, 'turnsUsed' | 'maxTurns' | 'budget'>;
  /** Count of symbol/library absence claims on a refusal disproved by the host (#197). */
  contradictedSymbolClaims?: number;
};

/**
 * The share of its budget a blocker-free refusal must have used to count as
 * exhaustion (AC-18.16). An agent that sees the end coming refuses a few turns
 * early ("I can't finish in the turns left", #446 at 37 of 40); the budget is
 * what that retry needs, and the numbers on the result say so without any
 * reading of the refusal's prose.
 */
export const NEAR_BUDGET_FRACTION = 0.8;

function budgetOf(stats: ClassifiableRun['stats']): number | null {
  if (!stats) return null;
  const budget = stats.budget ?? stats.maxTurns;
  return budget > 0 ? budget : null;
}

function refusedNearBudget(res: ClassifiableRun): boolean {
  if (res.outcome !== 'refused') return false;
  const budget = budgetOf(res.stats);
  return budget !== null && res.stats!.turnsUsed >= Math.ceil(NEAR_BUDGET_FRACTION * budget);
}

export function classifyAttempt(res: ClassifiableRun): AttemptCause {
  if (res.outcome === 'refused' && (res.blockers?.length ?? 0) > 0) return 'constraint-conflict';
  if (res.outcome === 'refused' && (res.contradictedSymbolClaims ?? 0) > 0) return 'unverified-refusal';
  if (res.exitPath === 'turn-budget-exhausted') return 'turn-budget-exhausted';
  if (refusedNearBudget(res)) return 'turn-budget-exhausted';
  return 'other';
}

export interface RefusalSymbolVerification {
  /** Blockers that survived deterministic symbol-availability verification. */
  verifiedBlockers: RefusalBlocker[];
  /** Blockers dropped because their symbol or library absence premise is false. */
  disprovedBlockers: RefusalBlocker[];
  /** Deduplicated machine-verified contradictions across summary, blockers, and recorded constraints. */
  contradictions: SymbolContradiction[];
  /** Constraint keys whose symbol-availability premise was contradicted. */
  disprovedConstraintKeys: string[];
}

/**
 * Deterministically verify a refused attempt's symbol and library availability
 * claims across its summary, structured `blockers`, and `record_constraint`
 * calls (#197). Any blocker whose own absence premise (or registered constraint
 * value) is disproved by the host's libraries is demoted so a fabricated
 * environmental constraint cannot force an AC-18 decision stop, while genuine
 * electrical or budget blockers remain intact.
 */
export async function verifyRefusalSymbolClaims(input: {
  summary: string;
  blockers?: RefusalBlocker[];
  registry?: ConstraintRegistry;
  recordedConstraints?: RecordedConstraintClaim[];
  verifyOpts?: VerifySymbolClaimsOptions;
}): Promise<RefusalSymbolVerification> {
  const rawBlockers = input.blockers ?? [];
  if (input.verifyOpts?.lookup === null) {
    return {
      verifiedBlockers: [...rawBlockers],
      disprovedBlockers: [],
      contradictions: [],
      disprovedConstraintKeys: [],
    };
  }

  // Share one lazy filesystem lookup across summary, blockers, and recorded
  // constraints so disk directories are scanned at most once, and not at all
  // when no text contains an absence clause.
  let cachedLookupPromise: Promise<SymbolLookup | null> | undefined;
  const lazyLookup: SymbolLookup = {
    async installedLibraries() {
      cachedLookupPromise ??=
        input.verifyOpts?.lookup !== undefined
          ? Promise.resolve(input.verifyOpts.lookup)
          : createFsSymbolLookup(input.verifyOpts?.dirs);
      const l = await cachedLookupPromise;
      return l ? l.installedLibraries() : new Map();
    },
    async resolveSymbol(libId) {
      cachedLookupPromise ??=
        input.verifyOpts?.lookup !== undefined
          ? Promise.resolve(input.verifyOpts.lookup)
          : createFsSymbolLookup(input.verifyOpts?.dirs);
      const l = await cachedLookupPromise;
      return l ? l.resolveSymbol(libId) : { status: 'no-library' };
    },
    async librarySymbols(lib) {
      cachedLookupPromise ??=
        input.verifyOpts?.lookup !== undefined
          ? Promise.resolve(input.verifyOpts.lookup)
          : createFsSymbolLookup(input.verifyOpts?.dirs);
      const l = await cachedLookupPromise;
      return l ? l.librarySymbols(lib) : null;
    },
    async searchSymbols(query, cap) {
      cachedLookupPromise ??=
        input.verifyOpts?.lookup !== undefined
          ? Promise.resolve(input.verifyOpts.lookup)
          : createFsSymbolLookup(input.verifyOpts?.dirs);
      const l = await cachedLookupPromise;
      return l ? l.searchSymbols(query, cap) : [];
    },
  };
  const sharedOpts: VerifySymbolClaimsOptions = {
    ...(input.verifyOpts?.cap !== undefined ? { cap: input.verifyOpts.cap } : {}),
    lookup: lazyLookup,
  };

  const contradictions: SymbolContradiction[] = [];
  const seenContradictions = new Set<string>();
  const merge = (items: readonly SymbolContradiction[]): void => {
    for (const c of items) {
      const key = `${c.kind}:${c.claim.toLowerCase()}`;
      if (!seenContradictions.has(key)) {
        seenContradictions.add(key);
        contradictions.push(c);
      }
    }
  };

  const recordedByKey = new Map<string, string>();
  for (const rc of input.recordedConstraints ?? []) {
    recordedByKey.set(rc.key, rc.text);
  }

  const verifiedBlockers: RefusalBlocker[] = [];
  const disprovedBlockers: RefusalBlocker[] = [];
  const disprovedKeys = new Set<string>();

  for (const b of rawBlockers) {
    const parts = [b.required, b.found];
    if (input.registry && Object.hasOwn(input.registry, b.constraint)) {
      const entry = input.registry[b.constraint];
      if (typeof entry?.value === 'string' && entry.value) parts.push(entry.value);
      if (entry?.forbidden?.length) parts.push(`forbidden: ${entry.forbidden.join(', ')}`);
    }
    const recordedText = recordedByKey.get(b.constraint);
    if (recordedText) parts.push(recordedText);

    const check = await verifySymbolAvailabilityClaims(parts.join('\n'), sharedOpts);
    if (check.contradictions.length > 0) {
      disprovedBlockers.push(b);
      disprovedKeys.add(b.constraint);
      merge(check.contradictions);
    } else {
      verifiedBlockers.push(b);
    }
  }

  for (const rc of input.recordedConstraints ?? []) {
    const check = await verifySymbolAvailabilityClaims(rc.text, sharedOpts);
    if (check.contradictions.length > 0) {
      disprovedKeys.add(rc.key);
      merge(check.contradictions);
    }
  }

  const summaryCheck = await verifySymbolAvailabilityClaims(input.summary, sharedOpts);
  merge(summaryCheck.contradictions);

  return {
    verifiedBlockers,
    disprovedBlockers,
    contradictions,
    disprovedConstraintKeys: [...disprovedKeys],
  };
}

/**
 * Why a refusal was classified as exhaustion, for the cause line and the
 * summary note (`refused at turn 37 of 40`); empty for every other case.
 */
export function causeNote(res: ClassifiableRun, cause: AttemptCause): string {
  if (cause !== 'turn-budget-exhausted' || !refusedNearBudget(res)) return '';
  return `refused at turn ${res.stats!.turnsUsed} of ${budgetOf(res.stats)}`;
}

/**
 * The next attempt's turn budget after an exhaustion (design D3): 1.5× the
 * previous attempt's, rounded up, never above 3× the stage's starting budget.
 * 40 → 60 → 90 → 120, then 120 for good.
 */
export function nextBudget(prev: number, start: number): number {
  return Math.min(Math.ceil(prev * 1.5), start * 3);
}

/**
 * Stages whose mutations are docs, `openspec/` and the constraint registry, never
 * KiCad files. A retry of one of these resumes from the previous attempt's
 * preserved draft (design D5); KiCad-touching stages keep the plain rollback.
 */
export const DOCS_ONLY_STAGES = ['spec-seed', 'architecture', 'part-selection'] as const;

export function isDocsOnlyStage(name: string): boolean {
  return (DOCS_ONLY_STAGES as readonly string[]).includes(name);
}

/**
 * The decision block a verified constraint conflict prints and writes (design
 * D4): per blocker the key, the required value, the failing candidate, the
 * attempt and the document the constraint was recorded from; the two ways
 * forward; and how to resume. No absolute path, no stack trace.
 */
export function renderDecisionStop(input: {
  stage: string;
  attempt: number;
  blockers: RefusalBlocker[];
  registry: ConstraintRegistry;
}): { terminal: string; markdown: string } {
  // Own properties only: a key such as "constructor" is not a registered constraint.
  const sourceOf = (key: string): string | undefined =>
    Object.hasOwn(input.registry, key) ? input.registry[key]?.source : undefined;
  const items = input.blockers.map((b) => {
    const source = sourceOf(b.constraint);
    return {
      head: `${b.constraint}: required ${b.required}; found ${b.found}`,
      tail: `attempt ${input.attempt}${source ? `; recorded from ${source}` : ''}`,
    };
  });
  const sources = [...new Set(input.blockers.map((b) => sourceOf(b.constraint)).filter(Boolean))];
  const where = sources.length ? ` (${sources.join(', ')})` : '';
  const routes = [
    `Revise the constraint where it is recorded${where} and in .copperhead/constraints.json, if the requirement is wrong.`,
    'Name a compliant part in the brief or docs/SUBSYSTEMS.md, if the requirement stands.',
  ];
  const resume = `Re-running \`copperhead create\` resumes at ${input.stage}.`;
  const terminal = [
    `Decision needed: ${input.stage} cannot satisfy a recorded constraint.`,
    ...items.map((i) => `  - ${i.head} (${i.tail})`),
    'Two ways forward:',
    ...routes.map((r, i) => `  ${i + 1}. ${r}`),
    resume,
  ].join('\n');
  const markdown = [
    '## Decision needed',
    '',
    `${input.stage} cannot satisfy a recorded constraint:`,
    '',
    ...items.map((i) => `- **${i.head}** (${i.tail})`),
    '',
    'Two ways forward:',
    '',
    ...routes.map((r, i) => `${i + 1}. ${r}`),
    '',
    resume,
  ].join('\n');
  return { terminal, markdown };
}

/**
 * Record, in the attempt's own `summary.md`, how the pipeline classified the
 * attempt and what it did next (AC-18.6), plus any block the stop rendered.
 * Best-effort: a scripted run with no transcript dir, or a missing summary,
 * records nothing and never throws.
 */
export async function appendSummaryNote(transcriptDir: string, lines: string[], extraMarkdown?: string): Promise<void> {
  if (!transcriptDir) return;
  const file = path.join(transcriptDir, 'summary.md');
  if (!existsSync(file)) return;
  const body = ['', '## Pipeline', '', ...lines.map((l) => `- ${l}`), ...(extraMarkdown ? ['', extraMarkdown] : []), ''].join('\n');
  try {
    // Blocker fields and the supervisor's reason are free text from a model, so
    // this write redacts like every other summary and transcript write (AC-4.1).
    await appendFile(file, redactSecrets(body), 'utf8');
  } catch {
    // telemetry must never break a run
  }
}
