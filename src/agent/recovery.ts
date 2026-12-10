import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Msg, Provider } from './types.js';
import {
  resolveLibrarySymbol,
  searchInstalledSymbols,
  symbolSearchDirs,
  listInstalledLibraries,
  listLibrarySymbols,
  closestSymbolNames,
} from '../kicad/symlib.js';

/**
 * How many times a hung provider turn is retried before the run gives up. One
 * policy, two turn loops: the main agent loop and the nested skill sub-run.
 */
export const MAX_TURN_TIMEOUTS = 3;

/**
 * Thrown when a provider turn trips its watchdog. `idle`: no response or
 * progress for `ms`, so the call looks hung. `max`: still running at the hard
 * cap however much progress it reported, so the turn is too large, not hung.
 */
export class TurnTimeoutError extends Error {
  constructor(
    public readonly ms: number,
    public readonly kind: 'idle' | 'max' = 'idle',
  ) {
    super(kind === 'max' ? `turn still running after ${ms}ms (hard cap)` : `turn exceeded ${ms}ms without responding`);
    this.name = 'TurnTimeoutError';
  }
}

/**
 * Race `fn()` against a deadline so a hung provider call cannot stall the run
 * forever. On timeout, `onTimeout` runs (tear down the in-flight call, e.g.
 * provider.close()) and the returned promise rejects with TurnTimeoutError; the
 * caller decides whether to retry or fail. `ms <= 0` (or non-finite) disables the
 * watchdog and just awaits `fn()`.
 */
export async function withTimeout<T>(
  fn: () => Promise<T>,
  ms: number,
  onTimeout?: () => void | Promise<void>,
): Promise<T> {
  return withWatchdog(() => fn(), { idleMs: ms, ...(onTimeout ? { onTimeout } : {}) });
}

/**
 * The turn watchdog: `withTimeout` with the deadline measured from the last sign
 * of progress instead of from the start. `fn` receives an `activity` callback and
 * each call restarts the `idleMs` deadline, so a long turn that keeps producing
 * output is never mistaken for a hung one, while a call that reports nothing gets
 * `idleMs` as a plain whole-call deadline (unchanged for providers that cannot
 * stream). `maxMs` is a hard cap activity does not extend, so a turn that streams
 * forever still ends. The cap bounds a call that is producing output, so it only
 * trips once `fn` has reported progress (a silent call is judged by `idleMs`
 * alone, exactly as before the cap existed), and it is never shorter than
 * `idleMs` (a lower cap would cut off a turn the idle deadline alone allows).
 * `<= 0` (or non-finite) disables either limit; with both disabled this just
 * awaits `fn`.
 */
export async function withWatchdog<T>(
  fn: (activity: () => void) => Promise<T>,
  opts: { idleMs: number; maxMs?: number; onTimeout?: () => void | Promise<void> },
): Promise<T> {
  const idleOn = Number.isFinite(opts.idleMs) && opts.idleMs > 0;
  const maxMs = opts.maxMs ?? 0;
  const maxOn = Number.isFinite(maxMs) && maxMs > 0;
  if (!idleOn && !maxOn) return fn(() => {});
  const capMs = idleOn ? Math.max(maxMs, opts.idleMs) : maxMs;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  // Set once the race is decided either way, so a late activity() from an
  // abandoned call cannot re-arm a timer after the watchdog is done.
  let settled = false;
  // Whether fn has reported progress yet, and whether the cap came due while it
  // had not (see the cap timer below).
  let progressed = false;
  let capPassed = false;
  let trip!: (err: TurnTimeoutError) => void;
  const timeout = new Promise<never>((_, reject) => {
    trip = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      // Reject before tearing down: onTimeout (provider.close()) may reject the
      // in-flight call synchronously, and the race must settle on the timeout,
      // not on that teardown error, or the caller never sees TurnTimeoutError.
      reject(err);
      void Promise.resolve(opts.onTimeout?.()).catch(() => {});
    };
  });
  const armIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => trip(new TurnTimeoutError(opts.idleMs, 'idle')), opts.idleMs);
  };
  const activity = (): void => {
    if (settled) return;
    progressed = true;
    if (capPassed) return trip(new TurnTimeoutError(capMs, 'max'));
    if (idleOn) armIdle();
  };
  if (idleOn) armIdle();
  if (maxOn) {
    maxTimer = setTimeout(() => {
      // The cap bounds a turn that is producing output. A call that has reported
      // nothing yet stays under the idle deadline alone; if it starts reporting
      // progress later, the cap applies at that moment.
      if (progressed) trip(new TurnTimeoutError(capMs, 'max'));
      else capPassed = true;
    }, capMs);
  }
  try {
    return await Promise.race([fn(activity), timeout]);
  } finally {
    settled = true;
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
  }
}

export interface StageDiagnosis {
  verdict: 'retry' | 'abort';
  reason: string;
  /** When retrying: concrete instructions to prepend to the next attempt. */
  guidance?: string;
  /** Tokens the diagnosis call itself spent, so the pipeline can fold them into
   *  the stage's cost total (F6). Absent when the call threw before a response. */
  usage?: { inputTokens: number; outputTokens: number };
}

/** Extract the first brace-balanced JSON object from text, tolerating quoting and
 * escaping, and interpret it as a StageDiagnosis. Anything unparseable is treated
 * as "abort" so an ambiguous diagnosis never loops the pipeline forever. */
export function parseDiagnosis(text: string | null): StageDiagnosis {
  if (!text) return { verdict: 'abort', reason: 'no diagnosis produced' };
  const start = text.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const o = JSON.parse(text.slice(start, i + 1)) as Partial<StageDiagnosis>;
          const verdict = o.verdict === 'retry' ? 'retry' : 'abort';
          return {
            verdict,
            reason: typeof o.reason === 'string' ? o.reason : 'no reason given',
            ...(verdict === 'retry' && typeof o.guidance === 'string' && o.guidance.trim()
              ? { guidance: o.guidance.trim() }
              : {}),
          };
        } catch {
          break;
        }
      }
    }
  }
  return { verdict: 'abort', reason: 'diagnosis was not valid JSON' };
}

/** Compact, most-recent-last excerpt of a run's transcript for the diagnostician:
 * the last assistant message and the last few tool results, truncated. */
export async function transcriptExcerpt(transcriptDir: string, maxChars = 4000): Promise<string> {
  const p = path.join(transcriptDir, 'transcript.jsonl');
  if (!existsSync(p)) return '(no transcript)';
  let lines: string[];
  try {
    lines = (await readFile(p, 'utf8')).trim().split('\n');
  } catch {
    return '(transcript unreadable)';
  }
  const parts: string[] = [];
  for (const line of lines.slice(-12)) {
    try {
      const e = JSON.parse(line) as { type: string; data?: Record<string, unknown> };
      if (e.type === 'assistant' && typeof e.data?.text === 'string' && e.data.text) {
        parts.push(`[assistant] ${e.data.text}`);
      } else if (e.type === 'tool') {
        parts.push(`[${String(e.data?.name)}] ${String(e.data?.result ?? '').split('\n')[0]}`);
      }
    } catch {
      /* skip */
    }
  }
  const joined = parts.join('\n');
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
}

const LIB_ID_RE = /\b([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?):([A-Za-z0-9][A-Za-z0-9_.+-]*)/g;
const NON_LIB_PREFIXES = new Set(['copperhead_power', 'http', 'https', 'file', 'mailto', 'external', 'stash']);
const canonSym = (s: string): string => s.toLowerCase().replace(/[_\-.]/g, '');

/**
 * Deterministically re-probe every lib_id named in a failure narrative against
 * the installed libraries, so the diagnostician judges symbol-availability
 * claims from machine facts instead of the agent's prose. An agent that has
 * been dead-ended by wrong library nicknames concludes — and records — that
 * whole libraries are absent when they are installed; a refusal built on that
 * premise reads exactly like a genuine environmental gap, and the one thing
 * that distinguishes them is re-checking the named lib_ids, which costs no
 * LLM turn. Never throws; on any probe error it reports what it could.
 */
export async function symbolAvailabilityFacts(text: string, dirs?: string[], cap = 8): Promise<string> {
  const ids: string[] = [];
  // A library nickname is its `.kicad_sym` filename stem, so it can carry `-`
  // and `.` as well as `_` (`Custom-Parts`, `MyCorp.RF`) — a nickname the regex
  // truncates is probed as the wrong lib_id and reported absent, which is the
  // false negative this whole fact block exists to prevent. Separators are
  // interior only, so a trailing sentence period is not swallowed.
  for (const m of text.matchAll(LIB_ID_RE)) {
    const lib = m[1]!;
    const name = m[2]!.replace(/\.+$/, '');
    // Require letters on both sides: drops file:line refs ("create.ts:311"),
    // times and bare numbers. Engine-generated power symbols are not library
    // facts.
    if (!/[A-Za-z]/.test(lib) || !/[A-Za-z]/.test(name) || NON_LIB_PREFIXES.has(lib.toLowerCase())) continue;
    const libId = `${lib}:${name}`;
    if (!ids.includes(libId)) ids.push(libId);
  }
  if (!ids.length) return '';
  // Collection is unbounded but probing is capped, so a probe-heavy transcript
  // stays cheap. The overflow is named rather than dropped: the supervisor is
  // told these facts are ground truth, and silently probing 8 of 30 lib_ids
  // would let it read "unprobed" as "absent".
  const probed = ids.slice(0, cap);
  const unprobed = ids.slice(cap);
  let searchDirs: string[];
  try {
    searchDirs = dirs ?? (await symbolSearchDirs());
  } catch {
    return '';
  }
  if (!searchDirs.length) return '';
  // A directory with no readable library means nothing was checked: emitting
  // "not installed" lines as ground truth from that state is the exact false
  // absence this block exists to prevent (same guard as bomSymbolDossier).
  if (!(await listInstalledLibraries(searchDirs)).size) return '';
  const lines: string[] = [];
  for (const libId of probed) {
    const name = libId.slice(libId.indexOf(':') + 1);
    try {
      const r = await resolveLibrarySymbol(libId, searchDirs);
      if (r.status === 'ok') {
        lines.push(`- ${libId}: RESOLVES on this machine (${r.pins.length} pins)`);
      } else if (r.status === 'found-elsewhere') {
        // The resolver already located the part under another lib_id; saying
        // "not installed" here would be the exact false absence claim this
        // block exists to prevent.
        lines.push(`- ${libId}: not at that lib_id, but installed as: ${r.libIds.slice(0, 4).join(', ')}`);
      } else {
        const elsewhere = await searchInstalledSymbols(name, searchDirs, 4);
        const inThat =
          r.status === 'no-symbol' && r.candidates.length
            ? ` (closest in that library: ${r.candidates.slice(0, 4).join(', ')})`
            : '';
        const where = elsewhere.length
          ? `; installed as: ${elsewhere.join(', ')}`
          : `; no installed symbol matches "${name}" in any library`;
        lines.push(
          r.status === 'no-symbol'
            ? `- ${libId}: not in that library${inThat}${where}`
            : `- ${libId}: no library of that nickname is installed${where}`,
        );
      }
    } catch {
      // a single unreadable library must not sink the fact block
    }
  }
  if (!lines.length) return '';
  if (unprobed.length) {
    lines.push(
      `- NOT RE-PROBED (probe limit ${cap}): ${unprobed.join(', ')} — these were named in the text but not checked, so nothing above says whether they exist.`,
    );
  }
  return lines.join('\n');
}

/**
 * Injectable read-only symbol library lookup used to verify refusal and
 * supervisor abort claims deterministically without an LLM or host KiCad
 * install in unit tests (#197).
 */
export interface SymbolLookup {
  installedLibraries(): Promise<ReadonlyMap<string, string>>;
  resolveSymbol(libId: string): Promise<Awaited<ReturnType<typeof resolveLibrarySymbol>>>;
  librarySymbols(lib: string): Promise<{ lib: string; symbols: string[] } | null>;
  searchSymbols(query: string, cap?: number): Promise<string[]>;
}

/**
 * Default filesystem-backed `SymbolLookup` over `dirs` (or `symbolSearchDirs()`).
 * Returns null when no search directory holds a readable `.kicad_sym` file, so
 * an unconfigured test or headless machine never misreports library facts.
 */
export async function createFsSymbolLookup(dirs?: string[]): Promise<SymbolLookup | null> {
  let searchDirs: string[];
  try {
    searchDirs = dirs ?? (await symbolSearchDirs());
  } catch {
    return null;
  }
  if (!searchDirs.length) return null;
  const installed = await listInstalledLibraries(searchDirs);
  if (!installed.size) return null;
  return {
    installedLibraries: async () => installed,
    resolveSymbol: (libId) => resolveLibrarySymbol(libId, searchDirs, installed),
    librarySymbols: (lib) => listLibrarySymbols(lib, searchDirs, installed),
    searchSymbols: (query, cap = 6) => searchInstalledSymbols(query, searchDirs, cap, installed),
  };
}

export interface SymbolContradiction {
  /** The symbol or library identifier as cited in the refusal/abort text. */
  claim: string;
  /** How the host's symbol libraries contradict the absence claim. */
  kind: 'resolves' | 'library-candidates' | 'found-elsewhere' | 'library-exists';
  /** Concrete installed `Lib:Name` identifiers available on this machine. */
  available: string[];
  /** Human- and prompt-ready contradiction line. */
  detail: string;
}

export interface SymbolClaimCheck {
  contradictions: SymbolContradiction[];
}

export interface VerifySymbolClaimsOptions {
  /** Optional `.kicad_sym` directory override (used when `lookup` is omitted). */
  dirs?: string[];
  /** Injectable symbol source for deterministic offline tests; null disables probing. */
  lookup?: SymbolLookup | null;
  /** Maximum claims probed per check so pathological prose stays bounded. */
  cap?: number;
}

/** Bound scanned text so pathological or huge refusal summaries stay O(1)-bounded. */
export const MAX_CLAIM_TEXT_CHARS = 8192;

// Bounded O(n) Lib:Name matcher with no nested star quantifiers.
const BOUNDED_LIB_ID_SPAN_RE = /[`"']?\b([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}):([A-Za-z0-9][A-Za-z0-9_.+-]{0,63})[`"']?/g;

const LIST_GLUE_ONLY_RE = /^\s*(?:,\s*(?:and\s+|or\s+)?|\/|&|\band\b|\bor\b)\s*$/i;

// Header-style prefix ending in `:` immediately before a Lib:Name (or coordinated Lib:Name list).
const HEADER_SYMBOL_ABSENCE_PREFIX_RE = new RegExp(
  [
    '\\bVERIFIED\\s+ABSENT\\s*:\\s*(?:[([]\\s*)?$',
    '\\b(?:missing|absent|uninstalled|unresolvable|unresolved|unavailable|non-?existent)\\s+(?:kicad\\s+)?(?:symbols?|lib_ids?)(?:\\s+(?:in|on|from)\\s+this\\s+(?:machine|host|system))?\\s*:\\s*(?:[([]\\s*)?$',
    '(?:^|[:;,(-]\\s*)(?:missing|absent|uninstalled|unresolvable|unresolved)\\s*:\\s*(?:[([]\\s*)?$',
    "\\b(?:cannot|can\\s*not|can't|could\\s+not|couldn't|unable\\s+to|failed\\s+to)\\s+(?:find|locate|resolve)\\s+(?:the\\s+|any\\s+)?(?:(?:installed|stock|kicad)\\s+)?(?:symbols?|lib_ids?)\\s*:\\s*(?:[([]\\s*)?$",
    '\\b(?:there\\s+(?:is|are|was|were)\\s+no|(?:found\\s+)?no(?:\\s+such)?)\\s+(?:(?:installed|matching|stock|kicad)\\s+){0,3}(?:symbols?|lib_ids?)\\s*:\\s*(?:[([]\\s*)?$',
  ].join('|'),
  'i',
);

// Clause-style prefix directly before a Lib:Name (or coordinated Lib:Name list) with no `:`.
// Requires the Lib:Name list to end the claim or be followed only by an explicit symbol/library/host
// absence locative (`CLAUSE_PREFIX_ALLOWED_TAIL_RE`), never by a part/electrical qualifier such as
// `variant`, `grade`, `with 0.1% tolerance`, `under 10 uA`, or `meets 36 V`.
const CLAUSE_SYMBOL_ABSENCE_PREFIX_RE = new RegExp(
  [
    '\\b(?:missing|absent|uninstalled|unresolvable|unresolved|unavailable|non-?existent)\\s+(?:kicad\\s+)?(?:symbols?|lib_ids?)\\s+(?:[([]\\s*)?$',
    "\\b(?:cannot|can\\s*not|can't|could\\s+not|couldn't|unable\\s+to|failed\\s+to)\\s+(?:find|locate|resolve)\\s+(?:the\\s+|any\\s+)?(?:(?:installed|stock|kicad)\\s+)?(?:(?:symbols?|lib_ids?)(?:\\s+(?:for|named|called|matching))?\\s+)?(?:[([]\\s*)?$",
    '\\b(?:there\\s+(?:is|are|was|were)\\s+no|(?:found\\s+)?no(?:\\s+such)?)\\s+(?:(?:installed|matching|stock|kicad)\\s+){0,3}(?:(?:symbols?|lib_ids?)(?:\\s+(?:for|named|called|matching))?\\s+)?(?:[([]\\s*)?$',
  ].join('|'),
  'i',
);

const SYMBOL_LOCATIVE_PHRASE =
  '(?:here|(?:in|from|on|inside|within)\\s+(?:the\\s+|any\\s+|this\\s+|our\\s+|either\\s+)?(?:(?:installed|stock|local|kicad|global)\\s+){0,3}(?:(?:symbol\\s+)?librar(?:y|ies)|symbol\\s+set|machine|host|system|install(?:ation)?|[A-Za-z0-9_.-]+\\s+(?:symbol\\s+)?librar(?:y|ies))\\b)';

const LIBRARY_LOCATIVE_PHRASE =
  '(?:here|(?:in|from|on|inside|within)\\s+(?:the\\s+|any\\s+|this\\s+|our\\s+|either\\s+)?(?:(?:installed|stock|local|kicad|global)\\s+){0,3}(?:symbol\\s+set|machine|host|system|install(?:ation)?)\\b)';

const VERIFICATION_PAREN_RE_SRC = '(?:\\s*\\((?:verified|confirmed|checked|probed|searched)\\b[^()\\n]{0,100}\\))?';

const CLAIM_END_RE_SRC = `${VERIFICATION_PAREN_RE_SRC}(?:\\s*$|\\s*(?=[,.;:!?)}\\]]|\\b(?:and|or|so|because)\\b))`;

const SYMBOL_SUFFIX_ALLOWED_TAIL = `(?:\\s+anywhere)?(?:\\s+${SYMBOL_LOCATIVE_PHRASE})?(?:\\s+either)?${CLAIM_END_RE_SRC}`;

const LIBRARY_SUFFIX_ALLOWED_TAIL = `(?:\\s+anywhere)?(?:\\s+${LIBRARY_LOCATIVE_PHRASE}(?:\\s*\\((?:wanted|needed|for)\\b[^()\\n]{0,100}\\))?)?(?:\\s+either)?${CLAIM_END_RE_SRC}`;

const CLAUSE_PREFIX_ALLOWED_TAIL_RE = new RegExp(
  '^(?:' +
    '(?:\\s+(?:symbols?|lib_ids?))?' +
    '(?:\\s+(?:installed|present|available|found))?' +
    '(?:\\s+anywhere)?' +
    `(?:\\s+${SYMBOL_LOCATIVE_PHRASE})?` +
    '(?:\\s+either)?' +
    ')' +
    `${VERIFICATION_PAREN_RE_SRC}(?:\\s*$|\\s*(?=[,.;:!?)}\\]]|\\b(?:so|because)\\b))`,
  'i',
);

const LIBRARY_PREFIX_ALLOWED_TAIL_RE = new RegExp(
  '^(?:' +
    '(?:\\s+(?:installed|present|available|found))?' +
    '(?:\\s+anywhere)?' +
    `(?:\\s+${LIBRARY_LOCATIVE_PHRASE})?` +
    '(?:\\s+either)?' +
    ')' +
    `${VERIFICATION_PAREN_RE_SRC}(?:\\s*$|\\s*(?=[,.;:!?)}\\]]|\\b(?:so|because)\\b))`,
  'i',
);

// Subject-anchored predicate immediately following a Lib:Name (or coordinated Lib:Name list).
// Every branch enforces `SYMBOL_SUFFIX_ALLOWED_TAIL` so electrical, rating, variant, and feature
// predicates ("does not exist in a 0.1% tolerance variant", "is missing two UARTs", "lacks 24 GPIO",
// "without 24 channels", "unavailable in a 36 V rating", "is not supported by the budget") are excluded.
const SYMBOL_ABSENCE_CORE = [
  "(?:(?:does|do|did)\\s+not|(?:doesn't|don't|didn't))\\s+(?:exist|resolve)\\b",
  "(?:cannot|can\\s*not|can't|could\\s+not|couldn't)\\s+be\\s+(?:found|located|resolved)\\b",
  "(?:isn't|aren't|wasn't|weren't)\\s+(?:still\\s+|both\\s+|all\\s+|entirely\\s+|completely\\s+)?(?:installed|found|present|resolvable|available)\\b",
  "(?:isn't|aren't|wasn't|weren't)(?:\\s+(?:still|both|all|entirely|completely))?(?=\\s+" + SYMBOL_LOCATIVE_PHRASE + ')',
  '(?:(?:is|are|was|were)\\s+)?(?:still\\s+|both\\s+|all\\s+|entirely\\s+|completely\\s+)?(?:not\\s+(?:installed|found|present|resolvable|available)\\b|not(?=\\s+' +
    SYMBOL_LOCATIVE_PHRASE +
    ')|unresolvable\\b|unresolved\\b|uninstalled\\b|non-?existent\\b|absent\\b|missing\\b|unavailable\\b)',
].join('|');

const SYMBOL_ABSENCE_SUFFIX_RE = new RegExp(
  `^\\s*(?:(?::|-)\\s+)?(?:${SYMBOL_ABSENCE_CORE})${SYMBOL_SUFFIX_ALLOWED_TAIL}`,
  'i',
);

// Intransitive library-absence predicate immediately following `<Lib> library/libraries` or `<Lib>.kicad_sym`.
// Excludes "CopperAmp library is missing a rail-to-rail part" and "Audio library lacks X".
const LIBRARY_ABSENCE_CORE = [
  "(?:(?:does|do|did)\\s+not|(?:doesn't|don't|didn't))\\s+exist\\b",
  "(?:cannot|can\\s*not|can't|could\\s+not|couldn't)\\s+be\\s+(?:found|located)\\b",
  "(?:isn't|aren't|wasn't|weren't)\\s+(?:still\\s+|both\\s+|all\\s+|entirely\\s+|completely\\s+)?(?:installed|found|present|available)\\b",
  "(?:isn't|aren't|wasn't|weren't)(?:\\s+(?:still|both|all|entirely|completely))?(?=\\s+" + LIBRARY_LOCATIVE_PHRASE + ')',
  '(?:(?:is|are|was|were)\\s+)?(?:still\\s+|both\\s+|all\\s+|entirely\\s+|completely\\s+)?(?:not\\s+(?:installed|found|present|available)\\b|not(?=\\s+' +
    LIBRARY_LOCATIVE_PHRASE +
    ')|uninstalled\\b|non-?existent\\b|absent\\b|missing\\b|unavailable\\b)',
].join('|');

const LIBRARY_ABSENCE_SUFFIX_RE = new RegExp(
  `^\\s*(?:(?::|-)\\s+)?(?:${LIBRARY_ABSENCE_CORE})${LIBRARY_SUFFIX_ALLOWED_TAIL}`,
  'i',
);

// Prefix immediately before `<Lib list> [symbol] library/libraries` (e.g. "there is no Audio library",
// "missing the Audio and Isolator libraries", "cannot find the Audio library").
const LIBRARY_BEFORE_LIST_PREFIX_RE =
  /(?:\bthere\s+(?:is|are|was|were)\s+no|\b(?:found\s+)?no(?:\s+such)?|\bmissing|\babsent|\buninstalled|\b(?:cannot|can\s*not|can't|could\s+not|couldn't|unable\s+to|failed\s+to)\s+(?:find|locate))(?:\s+(?:the|any|either|both|installed|stock|kicad|entire|whole)){0,4}\s*$/i;

// Prefix immediately before `[symbol] library/libraries <Lib list>` (e.g. "missing symbol libraries: Audio, Isolator",
// "no library named Audio").
const LIBRARY_NOUN_PREFIX_RE =
  /\b(?:there\s+(?:is|are|was|were)\s+no|no(?:\s+such)?(?:\s+installed)?|missing|absent|uninstalled|unavailable|(?:cannot|can\s*not|can't|could\s+not|couldn't|unable\s+to|failed\s+to)\s+(?:find|locate))\s+(?:(?:installed|stock|kicad)\s+)*$/i;

// List header ending in `:` that explicitly introduces missing symbols or libraries on following bullet items.
const LIST_HEADER_SYMBOL_ABSENCE_RE =
  /\b(?:(?:symbols?|lib_ids?|librar(?:y|ies))\b[^:\n]{0,100}\b(?:missing|absent|unavailable|uninstalled|unresolvable|not\s+(?:installed|found|available|present)|(?:does|do)\s+not\s+exist)|(?:missing|absent|unavailable|uninstalled|unresolvable)\s+(?:(?:installed|stock|kicad|symbol)\s+){0,3}(?:symbols?|lib_ids?|librar(?:y|ies)))\s*:\s*$/i;

const LIST_HEADER_LIBRARY_ABSENCE_RE =
  /\b(?:librar(?:y|ies)\b[^:\n]{0,100}\b(?:missing|absent|unavailable|uninstalled|not\s+(?:installed|found|available|present)|(?:does|do)\s+not\s+exist)|(?:missing|absent|unavailable|uninstalled)\s+(?:(?:installed|stock|kicad|symbol)\s+){0,3}librar(?:y|ies))\s*:\s*$/i;

const POSITIVE_RESOLUTION_RE =
  /\b(?:resolves?|is\s+installed|are\s+installed|is\s+available|are\s+available|is\s+present|are\s+present)\b/i;

const LIBRARY_STOP_WORDS = new Set([
  'a', 'all', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'both', 'by',
  'called', 'can', 'cannot', 'completely', 'could', 'did', 'do', 'does', 'either',
  'entire', 'entirely', 'environmental', 'exist', 'exists', 'for', 'found', 'from',
  'full', 'gap', 'global', 'grade', 'grades', 'has', 'have', 'here', 'host',
  'however', 'in', 'including', 'install', 'installed', 'instead', 'into', 'is',
  'kicad', 'lack', 'lacks', 'libraries', 'library', 'local', 'machine', 'missing',
  'named', 'neither', 'no', 'none', 'nor', 'not', 'of', 'on', 'only', 'option',
  'options', 'or', 'our', 'package', 'packages', 'present', 'project', 'rather',
  'rating', 'ratings', 'reduced', 'replace', 'replacement', 'replacing',
  'required', 'set', 'some', 'standard', 'stock', 'such', 'symbol', 'symbols',
  'system', 'that', 'the', 'their', 'these', 'this', 'those', 'there', 'to',
  'tolerance', 'totally', 'unavailable', 'uninstalled', 'unknown', 'unlike',
  'variant', 'variants', 'verified', 'version', 'versions', 'versus', 'vs', 'was',
  'were', 'whole', 'with', 'without', 'yet',
]);

interface ClauseEntry {
  text: string;
  inheritedSymbolAbsence: boolean;
  inheritedLibraryAbsence: boolean;
}

/** Split claim text into clauses and propagate explicit missing-symbol/library list headers to bullets. */
function splitClaimClauses(text: string): ClauseEntry[] {
  const out: ClauseEntry[] = [];
  let listSymAbsence = false;
  let listLibAbsence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      listSymAbsence = false;
      listLibAbsence = false;
      continue;
    }
    const isListItem = /^(?:[-*•]|\d+[.)])\s+/.test(trimmed);
    const clauses = trimmed.split(/(?:[.!?;]\s+|\s+(?:but|while|whereas|although|though)\s+)/i);
    for (const clause of clauses) {
      const c = clause.trim();
      if (!c) continue;
      const inheritSym = isListItem && listSymAbsence && !POSITIVE_RESOLUTION_RE.test(c);
      const inheritLib = isListItem && listLibAbsence && !POSITIVE_RESOLUTION_RE.test(c);
      out.push({
        text: c,
        inheritedSymbolAbsence: inheritSym,
        inheritedLibraryAbsence: inheritLib,
      });
    }
    if (trimmed.endsWith(':')) {
      listSymAbsence = LIST_HEADER_SYMBOL_ABSENCE_RE.test(trimmed);
      listLibAbsence = LIST_HEADER_LIBRARY_ABSENCE_RE.test(trimmed);
    } else if (!isListItem) {
      listSymAbsence = false;
      listLibAbsence = false;
    }
  }
  return out;
}

/** Extract `Lib:Name` claims whose own subject/object group carries an explicit symbol-absence predicate. */
function extractSubjectAnchoredLibIds(
  clause: string,
  inheritedSymbolAbsence: boolean,
): Array<{ raw: string; lib: string; name: string }> {
  const spans: Array<{ raw: string; lib: string; name: string; start: number; end: number }> = [];
  for (const m of clause.matchAll(BOUNDED_LIB_ID_SPAN_RE)) {
    const rawLib = m[1]!;
    if (/[.-]$/.test(rawLib)) continue;
    const lib = rawLib.replace(/\.kicad_sym$/i, '');
    const name = m[2]!.replace(/\.+$/, '');
    if (!/[A-Za-z]/.test(lib) || !/[A-Za-z]/.test(name) || NON_LIB_PREFIXES.has(lib.toLowerCase())) continue;
    const start = m.index ?? 0;
    // Exclude trailing sentence dots we stripped from `name` so suffix inspection sees the `.`.
    const strippedDots = m[2]!.length - name.length;
    const end = start + m[0].length - strippedDots;
    spans.push({ raw: `${rawLib}:${name}`, lib, name, start, end });
  }
  if (!spans.length) return [];

  if (inheritedSymbolAbsence) {
    return spans.map(({ raw, lib, name }) => ({ raw, lib, name }));
  }

  // Group adjacent Lib:Name spans separated only by list conjunctions/commas ("Audio:TLV320 and Isolator:TLP").
  const groups: Array<{ items: typeof spans; start: number; end: number }> = [];
  for (const sp of spans) {
    const prev = groups[groups.length - 1];
    if (prev && LIST_GLUE_ONLY_RE.test(clause.slice(prev.end, sp.start))) {
      prev.items.push(sp);
      prev.end = sp.end;
    } else {
      groups.push({ items: [sp], start: sp.start, end: sp.end });
    }
  }

  const out: Array<{ raw: string; lib: string; name: string }> = [];
  for (const g of groups) {
    const before = clause.slice(Math.max(0, g.start - 160), g.start);
    const after = clause.slice(g.end, Math.min(clause.length, g.end + 160)).replace(/^[)\]]+/, '');
    const matchedPrefix =
      HEADER_SYMBOL_ABSENCE_PREFIX_RE.test(before) ||
      (CLAUSE_SYMBOL_ABSENCE_PREFIX_RE.test(before) && CLAUSE_PREFIX_ALLOWED_TAIL_RE.test(after));
    if (matchedPrefix || SYMBOL_ABSENCE_SUFFIX_RE.test(after)) {
      for (const { raw, lib, name } of g.items) out.push({ raw, lib, name });
    }
  }
  return out;
}

function cleanLibToken(raw: string): string | null {
  const tok = raw.replace(/^[`"'([{\s]+|[`"')\]}.,:;!?\s]+$/g, '').replace(/\.kicad_sym$/i, '');
  if (!tok || tok.length > 64 || !/[A-Za-z]/.test(tok)) return null;
  if (!/^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/.test(tok)) return null;
  if (LIBRARY_STOP_WORDS.has(tok.toLowerCase()) || NON_LIB_PREFIXES.has(tok.toLowerCase())) return null;
  return tok;
}

const LIB_CONJ_WORDS = new Set(['and', 'or', '&', '/']);
const LIB_PRE_ADJECTIVES = new Set(['the', 'any', 'either', 'both', 'installed', 'stock', 'kicad', 'entire', 'whole']);

/** Walk backward at the end of `before` to collect `<Lib1>, <Lib2> and <Lib3>` in O(k) time. */
function collectTrailingLibList(before: string): { libs: string[]; listStart: number } {
  // Tokenize the bounded `before` window (<= 160 chars) on whitespace and list punctuation.
  const parts = [...before.matchAll(/[(),[\]\/&]|[`"']?[A-Za-z0-9_.-]+[`"']?|\S+/g)];
  const libs: string[] = [];
  let listStart = before.length;
  let expectLib = true;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    const word = p[0];
    const lower = word.replace(/^[`"']+|[`"']+$/g, '').toLowerCase();
    if (word === ',' || LIB_CONJ_WORDS.has(lower)) {
      if (libs.length === 0) break;
      expectLib = true;
      continue;
    }
    if (!expectLib) {
      // Adjectives right before the first library ("the stock Audio and Isolator") end the list cleanly.
      break;
    }
    if (LIB_PRE_ADJECTIVES.has(lower)) break;
    const cleaned = cleanLibToken(word);
    if (!cleaned) break;
    libs.unshift(cleaned);
    listStart = p.index ?? 0;
    expectLib = false;
  }
  return { libs, listStart };
}

/** Walk forward at the start of `after` to collect `<Lib1>, <Lib2> and <Lib3>` in O(k) time. */
function collectLeadingLibList(after: string): string[] {
  const trimmed = after.replace(/^\s*(?::|\bnamed\b|\bcalled\b|\bsuch\s+as\b|\bincluding\b)\s*/i, '');
  const parts = [...trimmed.matchAll(/[(),[\]\/&]|[`"']?[A-Za-z0-9_.-]+[`"']?|\S+/g)];
  const libs: string[] = [];
  let expectLib = true;
  for (const p of parts) {
    const word = p[0];
    const lower = word.replace(/^[`"']+|[`"']+$/g, '').toLowerCase();
    if (word === ',' || LIB_CONJ_WORDS.has(lower)) {
      if (libs.length === 0) break;
      expectLib = true;
      continue;
    }
    if (!expectLib) break;
    if (LIB_PRE_ADJECTIVES.has(lower)) continue;
    const cleaned = cleanLibToken(word);
    if (!cleaned) break;
    if (!libs.includes(cleaned)) libs.push(cleaned);
    expectLib = false;
  }
  return libs;
}

/** Parse a plain bullet item under an `inheritedLibraryAbsence` header (`- Audio`, `* Audio, Isolator`) in O(k) time. */
function parseBareLibraryBullet(clause: string): string[] {
  const withoutMarker = clause.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim();
  if (!withoutMarker) return [];
  const core = withoutMarker
    .replace(
      /\s*\((?:verified|confirmed|checked|probed|searched|missing|absent|uninstalled|not\s+(?:installed|found|present|available)|wanted|needed|for)\b[^()\n]{0,100}\)\s*[.,;]?$/i,
      '',
    )
    .replace(
      /(?:\s*(?::|-)\s*(?:(?:is\s+|are\s+)?not\s+(?:installed|found|present|available)|(?:isn't|aren't)\s+(?:installed|found|present|available)|missing|absent|unavailable|uninstalled))?\s*[.,;]?$/i,
      '',
    )
    .trim();
  if (!core) return [];
  if (/[`"']?\b[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}:[A-Za-z0-9]/.test(core)) return [];
  const parts = [...core.matchAll(/,|\/|&|\S+/g)];
  const libs: string[] = [];
  let expectLib = true;
  for (const p of parts) {
    const word = p[0];
    const lower = word.replace(/^[`"']+|[`"']+$/g, '').toLowerCase();
    if (word === ',' || LIB_CONJ_WORDS.has(lower)) {
      if (libs.length === 0) return [];
      expectLib = true;
      continue;
    }
    if (!expectLib) return [];
    const cleaned = cleanLibToken(word);
    if (!cleaned) return [];
    if (!libs.includes(cleaned)) libs.push(cleaned);
    expectLib = false;
  }
  return expectLib ? [] : libs;
}

/** Extract library nicknames that a clause explicitly claims are themselves missing/uninstalled. */
function extractClaimedMissingLibraries(clause: string, inheritedLibraryAbsence = false): string[] {
  const normalized = clause.replace(/\[\s*(is|are|was|were)\s*\]/gi, '$1');
  const libs: string[] = [];
  const add = (tok: string): void => {
    if (!libs.includes(tok)) libs.push(tok);
  };

  // 1. `<Lib>.kicad_sym` files claimed missing (linear scan anchored on `.kicad_sym`).
  for (const m of normalized.matchAll(/[`"']?([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})\.kicad_sym[`"']?/gi)) {
    const rawLib = m[1]!;
    if (/[.-]$/.test(rawLib)) continue;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (normalized[end] === ':') continue; // Lib.kicad_sym:Name is a Lib:Name claim
    const before = normalized.slice(Math.max(0, start - 160), start);
    if (/\b(?:in|from|inside|within|into)\s+(?:the\s+)?$/i.test(before)) continue;
    const after = normalized.slice(end, Math.min(normalized.length, end + 160));
    if (
      inheritedLibraryAbsence ||
      HEADER_SYMBOL_ABSENCE_PREFIX_RE.test(before) ||
      ((CLAUSE_SYMBOL_ABSENCE_PREFIX_RE.test(before) || LIBRARY_BEFORE_LIST_PREFIX_RE.test(before)) &&
        LIBRARY_PREFIX_ALLOWED_TAIL_RE.test(after)) ||
      LIBRARY_ABSENCE_SUFFIX_RE.test(after)
    ) {
      const cleaned = cleanLibToken(rawLib);
      if (cleaned) add(cleaned);
    }
  }

  // 2. Keyword-anchored scan around `[symbol] library/libraries` (O(n), zero backtracking).
  for (const m of normalized.matchAll(/\b(?:symbol\s+)?librar(?:y|ies)\b/gi)) {
    const kwStart = m.index ?? 0;
    const kwEnd = kwStart + m[0].length;
    const before = normalized.slice(Math.max(0, kwStart - 160), kwStart);
    const after = normalized.slice(kwEnd, Math.min(normalized.length, kwEnd + 160));

    // 2a. `<Lib list> [symbol] library/libraries`
    const { libs: beforeLibs, listStart } = collectTrailingLibList(before);
    if (beforeLibs.length > 0) {
      const prefixBeforeList = before.slice(0, listStart);
      const isPrepositionalLocation =
        /\b(?:in|from|inside|within|into)\s+(?:(?:the|any|either|both|installed|stock|kicad)\s+)*$/i.test(
          prefixBeforeList,
        );
      if (
        !isPrepositionalLocation &&
        (inheritedLibraryAbsence ||
          (LIBRARY_BEFORE_LIST_PREFIX_RE.test(prefixBeforeList) && LIBRARY_PREFIX_ALLOWED_TAIL_RE.test(after)) ||
          LIBRARY_ABSENCE_SUFFIX_RE.test(after))
      ) {
        for (const tok of beforeLibs) add(tok);
      }
    }

    // 2b. `<absence-prefix> [symbol] library/libraries [: / named] <Lib list>`
    if (
      LIBRARY_NOUN_PREFIX_RE.test(before) ||
      /^\s+(?:not\s+(?:installed|found|present)|missing|absent|unavailable)\s*:/i.test(after)
    ) {
      const strippedAfter = after.replace(
        /^\s+(?:not\s+(?:installed|found|present)|missing|absent|unavailable)\s*:/i,
        ':',
      );
      for (const tok of collectLeadingLibList(strippedAfter)) add(tok);
    } else {
      // 2c. `library <Lib> does not exist / is not installed / is missing`
      const singleAfter = /^\s+([`"']?[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}[`"']?)(.*)$/s.exec(after);
      if (singleAfter && LIBRARY_ABSENCE_SUFFIX_RE.test(singleAfter[2]!)) {
        const cleaned = cleanLibToken(singleAfter[1]!);
        if (cleaned) add(cleaned);
      }
    }
  }

  // 3. Plain library-name bullet items under an explicit missing-library list header (`Missing libraries:\n- Audio`).
  if (inheritedLibraryAbsence && libs.length === 0) {
    for (const tok of parseBareLibraryBullet(normalized)) add(tok);
  }

  return libs;
}

const BARE_SYMBOL_PREFIX_RE = new RegExp(
  [
    '\\b(?:there\\s+(?:is|are|was|were)\\s+no|(?:found\\s+)?no(?:\\s+such)?)\\s+(?:(?:installed|matching|stock|kicad)\\s+){0,3}symbols?\\b(?!\\s+(?:variant|grade|version|option|rating|package|footprint)s?\\b)(?:\\s*(?:for|named|called|matching|:))?\\s*',
    '\\b(?:missing|absent|uninstalled|unavailable|unresolvable)\\s+(?:(?:installed|stock|kicad)\\s+){0,2}symbols?\\b(?!\\s+(?:variant|grade|version|option|rating|package|footprint)s?\\b)(?:\\s*(?:for|named|called|matching|:))?\\s*',
    "\\b(?:cannot|can\\s*not|can't|could\\s+not|couldn't|unable\\s+to|failed\\s+to)\\s+(?:find|locate|resolve)\\s+(?:(?:any|the|installed|matching|stock|kicad)\\s+){0,3}symbols?\\b(?!\\s+(?:variant|grade|version|option|rating|package|footprint)s?\\b)(?:\\s*(?:for|named|called|matching|:))?\\s*",
  ].join('|'),
  'gi',
);

const BARE_SYMBOL_SUFFIX_SCAN_RE = new RegExp(
  [
    "\\b(?:(?:does|do|did)\\s+not|(?:doesn't|don't|didn't))\\s+(?:exist|resolve)\\b",
    "\\b(?:(?:is|are|was|were)\\s+not|isn't|aren't|wasn't|weren't)\\s+(?:installed|found|present|resolvable|available)\\b",
    "\\b(?:cannot|can\\s*not|can't|could\\s+not|couldn't)\\s+be\\s+(?:found|located|resolved)\\b",
  ].join('|'),
  'gi',
);

const BARE_SYMBOL_DISQUALIFYING_TAIL_RE =
  /^\s*(?:variants?\b|grades?\b|versions?\b|options?\b|ratings?\b|packages?\b|footprints?\b|with\b|under\b|over\b|above\b|below\b|at\b|rated\b|meeting\b|meets\b|that\s+(?:meets?|supports?|handles?)\b)/i;

const BARE_SYMBOL_LOCATIVE_ANCHOR_RE = new RegExp(`^\\s*${SYMBOL_LOCATIVE_PHRASE}`, 'i');
const BARE_SYMBOL_SUFFIX_TAIL_RE = new RegExp(
  `^(?:${SYMBOL_SUFFIX_ALLOWED_TAIL}|\\s+(?:to\\s+replace|instead\\s+of|rather\\s+than)\\b)`,
  'i',
);
const BARE_SYMBOL_INTRO_RE =
  /\bsymbols?(?:\s+(?:suggestions?|candidates?|names?|ids?|probed|checked|queried|for|named|called)){0,4}\s*$/i;

function cleanBareSymToken(raw: string, alreadyNames: ReadonlySet<string>): string | null {
  const trimmedRight = raw.replace(/[.,;:!?)\]}]+$/, '');
  const wasQuoted = /^[`"']/.test(raw) && /[`"']$/.test(trimmedRight);
  const cleaned = raw.replace(/^[`"'([{\s]+|[`"')\]}.,:;!?\s]+$/g, '').replace(/\.+$/, '');
  if (cleaned.length < 4 || cleaned.length > 64) return null;
  if (cleaned === '__LIB_ID__' || cleaned === '__KICAD_SYM__') return null;
  if (!/^[A-Za-z][A-Za-z0-9_.+-]{3,63}$/.test(cleaned)) return null;
  if (!wasQuoted && !/[0-9_]/.test(cleaned)) return null;
  if (/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/.test(cleaned)) return null;
  if (/^[A-Za-z]{1,3}\d+[A-Za-z]?$/.test(cleaned) && cleaned.length <= 4) return null;
  if (/^\d+(?:\.\d+)?[A-Za-z]+$/.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  if (LIBRARY_STOP_WORDS.has(lower) || alreadyNames.has(lower)) return null;
  return cleaned;
}

const BARE_PRE_ARTICLES = new Set(['the', 'any', 'either', 'both']);

function collectLeadingBareSymList(
  after: string,
  alreadyNames: ReadonlySet<string>,
): { syms: string[]; endIndex: number } {
  const openMatch = /^\s*[([]\s*/.exec(after);
  const offset = openMatch ? openMatch[0].length : 0;
  const slice = after.slice(offset);
  const parts = [...slice.matchAll(/[(),[\]\/&]|[`"']?[A-Za-z0-9_.+-]+[`"']?|\S+/g)];
  const syms: string[] = [];
  let hasItem = false;
  let expectSym = true;
  let endIndex = offset;
  for (const p of parts) {
    const word = p[0];
    const bare = word.replace(/^[`"'([{]+|[`"')\]}.,:;!?]+$/g, '');
    const lower = bare.toLowerCase();
    if (word === ',' || LIB_CONJ_WORDS.has(lower)) {
      if (!hasItem) break;
      expectSym = true;
      continue;
    }
    if (!expectSym) break;
    if (BARE_PRE_ARTICLES.has(lower)) continue;
    if (bare === '__LIB_ID__') {
      hasItem = true;
      expectSym = false;
      endIndex = offset + (p.index ?? 0) + word.length;
      continue;
    }
    const cleaned = cleanBareSymToken(word, alreadyNames);
    if (!cleaned) break;
    if (!syms.includes(cleaned)) syms.push(cleaned);
    hasItem = true;
    expectSym = false;
    endIndex = offset + (p.index ?? 0) + word.length;
  }
  return { syms, endIndex };
}

function collectTrailingBareSymList(
  before: string,
  alreadyNames: ReadonlySet<string>,
): { syms: string[]; listStart: number } {
  const parts = [...before.matchAll(/[(),[\]\/&]|[`"']?[A-Za-z0-9_.+-]+[`"']?|\S+/g)];
  const syms: string[] = [];
  let hasItem = false;
  let listStart = before.length;
  let expectSym = true;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    const word = p[0];
    const bare = word.replace(/^[`"'([{]+|[`"')\]}.,:;!?]+$/g, '');
    const lower = bare.toLowerCase();
    if (word === ',' || LIB_CONJ_WORDS.has(lower)) {
      if (!hasItem) break;
      expectSym = true;
      continue;
    }
    if (!expectSym) break;
    if (BARE_PRE_ARTICLES.has(lower)) break;
    if (bare === '__LIB_ID__') {
      hasItem = true;
      listStart = p.index ?? 0;
      expectSym = false;
      continue;
    }
    const cleaned = cleanBareSymToken(word, alreadyNames);
    if (!cleaned) break;
    syms.unshift(cleaned);
    hasItem = true;
    listStart = p.index ?? 0;
    expectSym = false;
  }
  return { syms, listStart };
}

/** Extract bare symbol identifiers bound directly to a symbol-absence subject or object span. */
function extractBareSymbolClaims(clause: string, claimedLibIds: ReadonlySet<string>): string[] {
  if (!/\bsymbols?\b/i.test(clause)) return [];
  const stripped = clause
    .replace(BOUNDED_LIB_ID_SPAN_RE, ' __LIB_ID__ ')
    .replace(/\b[A-Za-z0-9_.-]{1,64}\.kicad_sym\b/gi, ' __KICAD_SYM__ ');
  const alreadyNames = new Set([...claimedLibIds].map((id) => id.slice(id.indexOf(':') + 1).toLowerCase()));
  const out: string[] = [];
  const add = (sym: string): void => {
    if (!out.includes(sym)) out.push(sym);
  };

  for (const m of stripped.matchAll(BARE_SYMBOL_PREFIX_RE)) {
    const prefixEnd = (m.index ?? 0) + m[0].length;
    const window = stripped.slice(prefixEnd, Math.min(stripped.length, prefixEnd + 160));
    const { syms, endIndex } = collectLeadingBareSymList(window, alreadyNames);
    if (!syms.length) continue;
    const tail = window.slice(endIndex).replace(/^[)\]]+/, '');
    if (BARE_SYMBOL_DISQUALIFYING_TAIL_RE.test(tail)) continue;
    if (/^\s*(?:in|from|on|inside|within)\b/i.test(tail) && !BARE_SYMBOL_LOCATIVE_ANCHOR_RE.test(tail)) continue;
    for (const sym of syms) add(sym);
  }

  for (const m of stripped.matchAll(BARE_SYMBOL_SUFFIX_SCAN_RE)) {
    const predStart = m.index ?? 0;
    const predEnd = predStart + m[0].length;
    const afterPred = stripped.slice(predEnd, Math.min(stripped.length, predEnd + 160));
    if (!BARE_SYMBOL_SUFFIX_TAIL_RE.test(afterPred)) continue;
    const beforePred = stripped.slice(Math.max(0, predStart - 160), predStart);
    const hadTrailingSymbolWord = /\bsymbols?\s*$/i.test(beforePred);
    const listWindow = beforePred.replace(/\bsymbols?\s*$/i, '').replace(/[)\]]\s*$/, '');
    const { syms, listStart } = collectTrailingBareSymList(listWindow, alreadyNames);
    if (!syms.length) continue;
    const introBeforeList = listWindow.slice(0, listStart).replace(/[([]\s*$/, '');
    if (hadTrailingSymbolWord || BARE_SYMBOL_INTRO_RE.test(introBeforeList)) {
      for (const sym of syms) add(sym);
    }
  }

  return out;
}

/** O(n) scan for distinctive part-like tokens, used to surface matching symbols first when a library is falsely claimed missing. */
function partHintsFromText(text: string): string[] {
  const hints: string[] = [];
  for (const m of text.matchAll(/\b[A-Za-z0-9_+-]{3,64}\b/g)) {
    const tok = m[0];
    if (!/^[A-Za-z]{2,}/.test(tok) || !/\d/.test(tok) || /^[A-Za-z]{1,2}\d+$/.test(tok)) continue;
    if (!hints.includes(tok)) {
      hints.push(tok);
      if (hints.length >= 8) break;
    }
  }
  return hints;
}

/**
 * Deterministically re-probe symbol and library absence claims in a refusal or
 * supervisor abort reason against the host's symbol libraries (#197). Returns
 * concrete contradictions whenever a cited-absent `lib_id` resolves (or yields
 * installed candidates) or a cited-missing library actually exists and holds
 * symbols. Never calls an LLM and never throws.
 */
export async function verifySymbolAvailabilityClaims(
  text: string,
  opts: VerifySymbolClaimsOptions = {},
): Promise<SymbolClaimCheck> {
  if (!text) return { contradictions: [] };
  const bounded = text.length > MAX_CLAIM_TEXT_CHARS ? text.slice(0, MAX_CLAIM_TEXT_CHARS) : text;
  if (!bounded.trim()) return { contradictions: [] };
  const clauses = splitClaimClauses(bounded);
  if (!clauses.length) return { contradictions: [] };

  const claimedLibIds: Array<{ raw: string; lib: string; name: string }> = [];
  const seenLibIds = new Set<string>();
  const claimedLibs: string[] = [];
  for (const { text: clause, inheritedSymbolAbsence, inheritedLibraryAbsence } of clauses) {
    for (const item of extractSubjectAnchoredLibIds(clause, inheritedSymbolAbsence)) {
      const key = `${item.lib}:${item.name}`;
      if (!seenLibIds.has(key)) {
        seenLibIds.add(key);
        claimedLibIds.push(item);
      }
    }
    for (const lib of extractClaimedMissingLibraries(clause, inheritedLibraryAbsence)) {
      if (!claimedLibs.includes(lib)) claimedLibs.push(lib);
    }
  }
  const bareSymbols: string[] = [];
  for (const { text: clause } of clauses) {
    for (const sym of extractBareSymbolClaims(clause, seenLibIds)) {
      if (!bareSymbols.includes(sym)) bareSymbols.push(sym);
    }
  }
  if (!claimedLibIds.length && !claimedLibs.length && !bareSymbols.length) {
    return { contradictions: [] };
  }

  let lookup: SymbolLookup | null;
  try {
    lookup = opts.lookup !== undefined ? opts.lookup : await createFsSymbolLookup(opts.dirs);
  } catch {
    return { contradictions: [] };
  }
  if (!lookup) return { contradictions: [] };

  let installed: ReadonlyMap<string, string>;
  try {
    installed = await lookup.installedLibraries();
  } catch {
    return { contradictions: [] };
  }
  if (!installed.size) return { contradictions: [] };

  const canonicalLibOf = (lib: string): string | null => {
    if (installed.has(lib)) return lib;
    const lower = lib.toLowerCase();
    for (const key of installed.keys()) {
      if (key.toLowerCase() === lower) return key;
    }
    return null;
  };

  const cap = opts.cap ?? 12;
  let probes = 0;
  const contradictions: SymbolContradiction[] = [];
  const contradictedLibs = new Set<string>();

  for (const { raw, lib, name } of claimedLibIds) {
    if (probes >= cap) break;
    probes++;
    const canonicalLib = canonicalLibOf(lib);
    const probeId = `${canonicalLib ?? lib}:${name}`;
    try {
      const r = await lookup.resolveSymbol(probeId);
      if (r.status === 'ok') {
        const resolvedId = probeId;
        contradictedLibs.add((canonicalLib ?? lib).toLowerCase());
        contradictions.push({
          claim: raw,
          kind: 'resolves',
          available: [resolvedId],
          detail:
            resolvedId === raw
              ? `${raw} resolves on this machine (${r.pins.length} pins).`
              : `${raw} resolves on this machine as ${resolvedId} (${r.pins.length} pins).`,
        });
        continue;
      }
      if (r.status === 'no-symbol' && r.candidates.length > 0) {
        const targetLib = canonicalLib ?? lib;
        // A case- or separator-only difference in the symbol name resolves to that exact canonical symbol.
        const exactMatch = r.candidates.find((c) => canonSym(c) === canonSym(name));
        if (exactMatch) {
          const exactId = `${targetLib}:${exactMatch}`;
          const exactRes = await lookup.resolveSymbol(exactId).catch(() => null);
          const pinsNote = exactRes && exactRes.status === 'ok' ? ` (${exactRes.pins.length} pins)` : '';
          contradictedLibs.add(targetLib.toLowerCase());
          contradictions.push({
            claim: raw,
            kind: 'resolves',
            available: [exactId],
            detail: `${raw} resolves on this machine as ${exactId}${pinsNote}.`,
          });
          continue;
        }
        const available = r.candidates.slice(0, 6).map((c) => `${targetLib}:${c}`);
        contradictedLibs.add(targetLib.toLowerCase());
        contradictions.push({
          claim: raw,
          kind: 'library-candidates',
          available,
          detail: `${raw} is not an exact symbol name, but library "${targetLib}" is installed and yields matching symbol(s): ${available.join(', ')}.`,
        });
        continue;
      }
      const crossHits =
        r.status === 'found-elsewhere'
          ? r.libIds.slice(0, 6)
          : (await lookup.searchSymbols(name, 6)).slice(0, 6);
      if (crossHits.length > 0) {
        for (const hit of crossHits) {
          const hitLib = hit.slice(0, hit.indexOf(':'));
          if (hitLib) contradictedLibs.add(hitLib.toLowerCase());
        }
        contradictions.push({
          claim: raw,
          kind: 'found-elsewhere',
          available: crossHits,
          detail: `${raw} is not at that lib_id, but matching symbol(s) are installed on this machine: ${crossHits.join(', ')}.`,
        });
      }
    } catch {
      // ignore single-probe errors so healthy probes still report
    }
  }

  const partHints = partHintsFromText(bounded);
  for (const lib of claimedLibs) {
    if (probes >= cap) break;
    const canonicalLib = canonicalLibOf(lib);
    if (!canonicalLib) continue;
    if (contradictedLibs.has(canonicalLib.toLowerCase())) continue;
    probes++;
    try {
      const info = await lookup.librarySymbols(canonicalLib);
      if (!info || info.symbols.length === 0) continue;
      const hinted: string[] = [];
      for (const hint of partHints) {
        for (const match of closestSymbolNames(info.symbols, hint, 3)) {
          if (!hinted.includes(match)) hinted.push(match);
        }
      }
      const chosen = (hinted.length ? hinted : info.symbols).slice(0, 6);
      const available = chosen.map((s) => `${info.lib}:${s}`);
      contradictedLibs.add(info.lib.toLowerCase());
      contradictions.push({
        claim: lib,
        kind: 'library-exists',
        available,
        detail: `library "${info.lib}" is installed on this machine (${info.symbols.length} symbol(s), including: ${available.join(', ')}).`,
      });
    } catch {
      // ignore single-library read errors
    }
  }

  const reportedAvailable = new Set(contradictions.flatMap((c) => c.available.map((id) => id.toLowerCase())));
  for (const sym of bareSymbols) {
    if (probes >= cap) break;
    probes++;
    try {
      const hits = await lookup.searchSymbols(sym, 6);
      const exactHits = hits.filter(
        (id) =>
          canonSym(id.slice(id.indexOf(':') + 1)) === canonSym(sym) &&
          !reportedAvailable.has(id.toLowerCase()),
      );
      if (exactHits.length > 0) {
        const available = exactHits.slice(0, 6);
        for (const id of available) reportedAvailable.add(id.toLowerCase());
        contradictions.push({
          claim: sym,
          kind: 'resolves',
          available,
          detail: `symbol "${sym}" is installed on this machine as: ${available.join(', ')}.`,
        });
      }
    } catch {
      // ignore single-search errors
    }
  }

  return { contradictions };
}

export interface RecordedConstraintClaim {
  key: string;
  text: string;
}

/**
 * Extract `record_constraint` tool-call arguments from a run's transcript so
 * fabricated symbol-absence constraints recorded during a refused attempt
 * (before rollback restored `.copperhead/constraints.json`) are re-probed too.
 */
export async function transcriptRecordedConstraints(transcriptDir: string): Promise<RecordedConstraintClaim[]> {
  if (!transcriptDir) return [];
  const p = path.join(transcriptDir, 'transcript.jsonl');
  if (!existsSync(p)) return [];
  let lines: string[];
  try {
    lines = (await readFile(p, 'utf8')).trim().split('\n');
  } catch {
    return [];
  }
  const byKey = new Map<string, string>();
  for (const line of lines) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as {
        type?: string;
        data?: { name?: string; args?: Record<string, unknown> };
      };
      if (e.type !== 'tool' || e.data?.name !== 'record_constraint') continue;
      const args = e.data.args ?? {};
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      if (!key) continue;
      const parts: string[] = [];
      if (typeof args.value === 'string' && args.value.trim()) parts.push(args.value.trim());
      if (Array.isArray(args.forbidden)) {
        const forbidden = args.forbidden.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
        if (forbidden.length) parts.push(`forbidden: ${forbidden.join(', ')}`);
      }
      if (parts.length) byKey.set(key, parts.join('; '));
    } catch {
      /* skip malformed line */
    }
  }
  return [...byKey.entries()].map(([key, text]) => ({ key, text }));
}

/**
 * Format deterministic symbol-availability contradictions for injection into
 * the next attempt's recovery guidance (#197).
 */
export function formatSymbolContradictions(
  contradictions: readonly SymbolContradiction[],
  disprovedConstraintKeys: readonly string[] = [],
): string {
  if (!contradictions.length) return '';
  const lines = [
    'Machine-verified contradiction of the previous attempt\'s symbol-availability claim (deterministic re-probe against this host\'s installed KiCad symbol libraries):',
    ...contradictions.map((c) => `- ${c.detail}`),
    'Use these installed lib_ids (or query search_symbols and symbol_pins) instead of refusing on symbol or library availability.',
  ];
  if (disprovedConstraintKeys.length) {
    lines.push(
      `Remove or revise the contradicted constraint(s) (${disprovedConstraintKeys.join(', ')}) in .copperhead/constraints.json and their source document if restored from the previous draft.`,
    );
  }
  return lines.join('\n');
}

/**
 * Ask the model whether a failed/incomplete stage is worth retrying, and if so
 * how. Uses a fresh, tool-less provider turn (the same saved-login backend the
 * pipeline runs on), so no extra credentials or config are needed. Any error or
 * ambiguity resolves to "abort" — recovery must fail safe toward reporting to the
 * human rather than looping.
 */
export async function diagnoseStageFailure(
  provider: Provider,
  input: {
    stageName: string;
    stageGoal: string;
    failure: string;
    excerpt: string;
    attempt: number;
    maxAttempts: number;
    /** Deterministic re-probe results for lib_ids named in the failure/excerpt
     *  (`symbolAvailabilityFacts`); authoritative over the transcript's claims. */
    symbolFacts?: string;
  },
): Promise<StageDiagnosis> {
  const system =
    'You are the recovery supervisor for an automated KiCad PCB-design pipeline. ' +
    'A stage just failed or ended without meeting its completion contract. Judge whether ' +
    'another automated attempt is likely to succeed, or whether a human should intervene. ' +
    'Be decisive and terse.';
  const user =
    `Stage: ${input.stageName}\n` +
    `Stage goal: ${input.stageGoal}\n` +
    `Failure: ${input.failure}\n` +
    `This was attempt ${input.attempt} of ${input.maxAttempts}.\n\n` +
    `Recent transcript (most recent last):\n${input.excerpt}\n\n` +
    (input.symbolFacts
      ? `Machine-verified symbol facts — a deterministic re-probe of the lib_ids named above, run just now against this machine's installed KiCad libraries. Each line reported below is ground truth and overrides anything the transcript claims about that symbol's availability. Coverage may be partial: a lib_id listed as NOT RE-PROBED, or absent from this block entirely, is unknown, never confirmed absent.\n${input.symbolFacts}\n\n`
      : '') +
    'Reply with ONLY a JSON object, no prose:\n' +
    '{"verdict":"retry"|"abort","reason":"<one sentence>","guidance":"<if retry: concrete, specific instructions to prepend to the next attempt so it avoids this failure; otherwise empty>"}\n' +
    '- "retry" if the failure looks transient or fixable with clearer instructions (a dropped or locked tool call, an empty/no-op edit, a skipped step, a hung provider call that timed out, a formatting slip).\n' +
    '- a turn stopped at the hard time cap while still producing output (turnMaxMs, "too large, not hung") is NOT transient: repeating it hits the cap again. Retry only with guidance that splits that work into several smaller edits (e.g. one part or one sheet section per edit).\n' +
    '- "abort" if repeating the same attempt will not help and a human should look (missing inputs, a genuine dead-end, or the same failure already seen on a prior attempt).\n' +
    '- an agent\'s claim that a symbol or library is absent is NOT evidence: agents dead-ended by wrong library nicknames routinely conclude whole libraries are missing. If the machine-verified facts contradict the failure\'s premise (a cited-absent lib_id RESOLVES, or the part is installed under another library), the verdict is "retry", with guidance quoting the correct lib_ids.';
  const messages: Msg[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  try {
    const turn = await provider.chat(messages, []);
    return { ...parseDiagnosis(turn.text), usage: turn.usage };
  } catch (e) {
    return { verdict: 'abort', reason: `diagnosis call failed: ${(e as Error).message}` };
  }
}
