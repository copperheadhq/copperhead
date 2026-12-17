import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';

export interface CheckResultLike {
  ok: boolean;
  erc: { ok: boolean; violations: number } | null;
  drc: {
    ok: boolean;
    violations: number;
    unrouted?: number;
    intrinsic?: number;
    fills?: {
      stale?: boolean;
      staleAccountsFor?: number;
      staleZones?: string[];
      unfilled?: string[];
      notChecked?: string;
    };
  } | null;
  drift?: {
    ok: boolean;
    mismatches?: Array<{ doc: string; claim: string; actual: string }>;
    warning?: string;
  };
  openspec?: { ok: boolean; detail?: string } | null;
  constraints?: {
    ok: boolean;
    violations?: Array<{ key: string; description: string; source: string }>;
  };
  legibility?: {
    findings?: unknown[];
    counts?: { error?: number; advisory?: number };
    skipped?: unknown[];
    disabled?: unknown[];
    suppressed?: unknown[];
    score?: {
      composite: number;
      metrics?: unknown[];
      style?: unknown;
      cap?: { appliedAt?: number; reason: string } | null;
      legibility?: { error: number; advisory: number };
    } | null;
  };
}

export interface ActionOutputs {
  ok: string;
  'erc-ok': string;
  'erc-violations': string;
  'drc-ok': string;
  'drc-violations': string;
  'drc-unrouted': string;
  'drc-intrinsic': string;
  'drc-stale-fills': string;
  'drift-ok': string;
  'drift-mismatches': string;
  'openspec-ok': string;
  'constraints-ok': string;
  'legibility-score': string;
  'result-json': string;
}

export const MAX_SUMMARY_DETAILS_BYTES: number;

export function parseCheckJson(rawStdout: unknown): CheckResultLike | null;

export function extractOutputs(result: CheckResultLike, resultJsonPath?: string): ActionOutputs;

export function truncateDetailsForSummary(
  text: unknown,
  maxBytes?: number,
): { text: string; truncated: boolean };

export function formatStepSummary(
  result: CheckResultLike,
  options?: {
    repoPath?: string;
    hardwareError?: string;
    failureDetails?: string;
    detailError?: string;
  },
): string;

export function formatFailureSummary(
  exitCode: number,
  stderrText: unknown,
  stdoutText?: unknown,
  heading?: string,
  leadText?: string,
): string;

export function writeGithubOutput(outputFile: string | undefined, outputs: Record<string, string>): void;

export function uniqueResultJsonPath(tempDir: string, repoPath?: string): string;

export function resolveRunnerCommand(
  options: {
    command?: string;
    prefixArgs?: string[];
    copperheadVersion?: string;
    actionPath?: string;
  },
  platform?: NodeJS.Platform,
): { command: string; prefixArgs: string[]; shell: boolean };

export function runActionCheck(options?: {
  cwd?: string;
  repoPath?: string;
  requireHardware?: boolean | string;
  stepSummary?: boolean | string;
  tempDir?: string;
  resultJsonPath?: string;
  command?: string;
  prefixArgs?: string[];
  copperheadVersion?: string;
  actionPath?: string;
  env?: NodeJS.ProcessEnv;
  githubOutput?: string;
  githubStepSummary?: string;
  spawnSync?: (
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => SpawnSyncReturns<string>;
}): {
  exitCode: number;
  outputs: ActionOutputs;
  summary: string;
  parsed: CheckResultLike | null;
  stderr: string;
};
