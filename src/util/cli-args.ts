/**
 * Pure argument helpers for the CLI surface. They live here rather than in
 * cli.ts because that module wires up commander and parses argv at import
 * time, which makes it untestable in-process: importing it runs the program.
 * Anything with a branch worth pinning belongs on this side of the line.
 */

import path from 'node:path';
import type { Option } from 'commander';
import type { BudgetExhaustedStats } from '../agent/loop.js';
import type { Provider } from '../agent/types.js';
import { type CompatSettings, type CopperheadConfig, resolveCompatSettings } from '../config.js';

/** Resolve `--repo` against the working directory; absolute paths pass through. */
export function repoOf(opts: { repo?: string }): string {
  return path.resolve(opts.repo ?? process.cwd());
}

/**
 * A name that starts with a dash is a name, not an option: `copperhead explain -5V` asks about a negative rail.
 * Commander cannot tell. It reports `-5V` as an unknown option and reads `-VBAT` as `-V` (the version flag) plus
 * letters, so it prints the version before the command is reached. `allowUnknownOption` on the command would
 * fix the first and not the second, and would turn a mistyped `--jsno` into a lookup. A word after `--` is always
 * an operand, so when an `explain` call has a word that starts with a single dash, this sets all its operands
 * after a `--` at the end of the call, in the order they were typed, before commander parses.
 *
 * The words commander can read as options stay in front of the `--`: a word that starts with `--` (a typo such
 * as `--jsno` still gets commander's "unknown option"), `-h`, the short options in `options`, and the value of an
 * option that takes one (`--repo <path>`, even when it starts with a dash). A call with no such word, a call
 * that has a `--` of its own, and every other command come back unchanged. `options` is the program's own option
 * list (`explain` has none of its own).
 */
export function explainArgv(
  argv: readonly string[],
  options: readonly Pick<Option, 'short' | 'long' | 'required'>[],
): string[] {
  const flagsOf = (o: Pick<Option, 'short' | 'long'>): string[] =>
    [o.short, o.long].filter((f): f is string => f !== undefined);
  const takesValue = new Set(options.filter((o) => o.required).flatMap(flagsOf));
  const shortFlags = new Set(['-h', ...options.flatMap((o) => (o.short ? [o.short] : []))]);

  const words = argv.slice(2);
  // the command is the first word that is no option and no option's value; a `--` ends the options
  let at = 0;
  while (at < words.length && words[at]!.startsWith('-') && words[at] !== '-') {
    if (words[at] === '--') return [...argv];
    at += takesValue.has(words[at]!) ? 2 : 1;
  }
  const rest = words.slice(at + 1);
  if (words[at] !== 'explain' || rest.includes('--')) return [...argv];

  const flags: string[] = [];
  const operands: string[] = [];
  let startsWithDash = false;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (takesValue.has(word)) {
      flags.push(word);
      if (i + 1 < rest.length) flags.push(rest[++i]!);
    } else if (word.startsWith('--') || shortFlags.has(word)) {
      flags.push(word);
    } else {
      operands.push(word);
      if (word.length > 1 && word.startsWith('-')) startsWithDash = true;
    }
  }
  return startsWithDash ? [...argv.slice(0, 2 + at + 1), ...flags, '--', ...operands] : [...argv];
}

/** `--max-turns` accepts only a positive integer; "5oops" and "NaN" refuse to start. */
export function parseMaxTurns(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--max-turns must be a positive integer, got "${raw}"`);
  }
  return n;
}

/**
 * Turns offered when the budget runs out: ceil of the ORIGINAL budget (design
 * D1), so repeat extensions offer the same increment instead of escalating
 * with the already-extended turn count.
 */
export function budgetExtraTurns(stats: Pick<BudgetExhaustedStats, 'maxTurns'>): number {
  return Math.ceil(stats.maxTurns / 2);
}

/** The attended "continue?" question, with the cost of the run so far spelled out. */
export function budgetPromptText(stats: BudgetExhaustedStats): string {
  const k = (n: number): string => `${(n / 1000).toFixed(1)}k`;
  return (
    `Turn budget exhausted (${stats.turnsUsed} turns, ${k(stats.tokensIn)} in / ${k(stats.tokensOut)} out, ` +
    `${stats.filesTouched.length} file(s) touched, ${stats.openObligations} open obligation(s)). ` +
    `Continue with ${budgetExtraTurns(stats)} more turns?`
  );
}

/**
 * The provider factory `copperhead review` hands its passes: one resumed provider session per pass
 * (only the new messages are sent each turn), and a `compat:<id>` model's endpoint and key variable
 * resolved from the environment and the design's config, as every other entry point does.
 */
export function reviewProviderFactory(
  config: CopperheadConfig,
  make: (model: string, sessionResume: boolean, compat: CompatSettings) => Promise<Provider>,
  env = process.env,
): (model: string) => Promise<Provider> {
  const compat = resolveCompatSettings(config, env);
  return (model) => make(model, true, compat);
}
