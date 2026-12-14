import type { CopperheadConfig } from '../config.js';
import type { CheckReport } from '../kicad/report.js';
import type { StaleFills } from '../kicad/zones.js';
import type { ObligationsLedger } from './ledger.js';
import type { Transcript } from './transcript.js';

/**
 * A structured reason a run could not finish (AC-18.1). `constraint` names a key
 * in the constraint registry; `required` is what it demands and `found` the
 * candidate that fails it, both in prose a reader can act on.
 */
export interface ConstraintConflictBlocker {
  kind: 'constraint-conflict';
  constraint: string;
  required: string;
  found: string;
}

/**
 * A required MPN whose symbol is not installed and has not been imported. Unlike
 * a registry conflict, this is never silently substituted (design D1 preserves a
 * required MPN), so the run must stop and tell the user which part to fetch.
 * `lcsc` is null when the brief or manifest does not name the LCSC id.
 */
export interface MissingSymbolBlocker {
  kind: 'missing-symbol';
  mpn: string;
  lcsc: string | null;
}

export type RefusalBlocker = ConstraintConflictBlocker | MissingSymbolBlocker;

export interface FinishRequest {
  outcome: 'done' | 'refuse';
  summary: string;
  /** Blockers whose constraint key the registry holds (design D1): the only ones that count. */
  blockers?: RefusalBlocker[];
  /** Blockers naming a key the registry does not hold: kept as prose, never a stop (AC-18.2). */
  unverifiedBlockers?: RefusalBlocker[];
}

/** Mutable state one run threads through every tool call. */
export interface RunContext {
  repoRoot: string;
  config: CopperheadConfig;
  transcript: Transcript;
  ledger: ObligationsLedger;
  runId: string;
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
  editsUnlocked: boolean;
  changeId: string | null;
  proposalValidated: boolean;
  filesTouched: Set<string>;
  decisions: string[];
  lastErc: CheckReport | null;
  lastDrc: CheckReport | null;
  /**
   * The board's text when the run started (null: no board then). An agent
   * run may leave nets unrouted, but never more than it started with: a
   * rise means it broke a connection (AC-15.39).
   */
  boardAtStart?: string | null;
  /** Unrouted connections on `boardAtStart`, computed on the first run_drc. */
  unroutedBaseline?: number;
  /** KiCad's DRC of `boardAtStart`, computed by the first auto_route that needs it: what the run's own edits are judged against (#590). */
  startDrc?: CheckReport | null;
  /**
   * The fill key (board text plus its rule files) last found to hold the
   * fills KiCad computes, so `run_drc` does not refill an unchanged board
   * again (refill-zone-fills D6).
   */
  fillsCurrent?: string;
  /** The last stale-fill check `run_drc` made on a board it may not write, by fill key, so an unchanged board is not refilled again to repeat it. */
  staleFillsAt?: { key: string; found: StaleFills };
  /** Set while a skill with no mutation tool runs (`generate_report`): `run_drc` then never writes the board. */
  readOnly?: boolean;
  /**
   * The DRC a read-only skill ran on a board this run edited. It checked the stored pour fills,
   * which the run's own `run_drc` refills first, so it feeds the report only: it never becomes
   * `lastDrc`, clears the DRC obligation, or counts as a repair cycle. Reset when a sub-run starts.
   */
  reportDrc?: CheckReport | null;
  /** The caller's completion contract, checked by `finish` (see RunOptions.stageGate). */
  stageGate?: () => Promise<string | null>;
  /** Last check_legibility counts; feeds the run summary's verification section. */
  lastLegibility: { error: number; advisory: number } | null;
  /** Last score composite (AC-16.21); recorded in the run summary. */
  lastScore: number | null;
  /** Last `check_drift` output; used by `generate_report` completion. */
  lastDrift?: string | null;
  repairCycles: number;
  /**
   * The most recent ERC and DRC reports, kept across edits. `lastErc`/`lastDrc`
   * are cleared by any schematic or board edit (they mean "verified since the
   * last edit"), so the repair budget compares against these instead (#331).
   */
  priorChecks?: { erc?: CheckReport; drc?: CheckReport };
  finishRequest: FinishRequest | null;
}
