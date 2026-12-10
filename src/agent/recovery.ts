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
    resolveSymbol: (libId) => resolveLibrarySymbol(libId, searchDirs),
    librarySymbols: (lib) => listLibrarySymbols(lib, searchDirs),
    searchSymbols: (query, cap = 6) => searchInstalledSymbols(query, searchDirs, cap),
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

const ABSENCE_CUE_RE = new RegExp(
  [
    '\\b(?:missing|absent|unavailable|unresolvable|unresolved|uninstalled|non-?existent)\\b',
    '\\bnot\\s+(?:be\\s+)?(?:installed|found|available|present|resolvable|supported|provided|included|in\\s+(?:the\\s+|any\\s+)?[A-Za-z0-9_.-]+\\s+librar(?:y|ies)|in\\s+(?:the\\s+|any\\s+)?librar(?:y|ies)|on\\s+this\\s+(?:machine|host|system))\\b',
    '\\b(?:does|do|did)\\s+not\\s+(?:exist|resolve|have|contain|include)\\b',
    "\\b(?:doesn't|don't|didn't)\\s+(?:exist|resolve|have|contain|include)\\b",
    "\\b(?:cannot|can\\s*not|can't|could\\s+not|couldn't|unable\\s+to|failed\\s+to)\\s+(?:find|locate|resolve)\\b",
    '\\bno\\s+(?:such\\s+)?(?:installed\\s+|matching\\s+|usable\\s+|valid\\s+)?(?:symbols?|librar(?:y|ies)|lib_ids?|candidates?|match(?:es)?)\\b',
    '\\b(?:lacks?|without)\\b',
    '\\breduced\\s+(?:symbol\\s+)?librar(?:y|ies)\\b',
    '\\b(?:environmental|library|symbol)\\s+gap\\b',
  ].join('|'),
  'i',
);

// Library-level absence cues exclude containment verbs ("Audio library lacks X",
// "Audio library does not contain X"), which affirm the library exists.
const LIBRARY_ABSENCE_CUE_RE = new RegExp(
  [
    '\\b(?:missing|absent|unavailable|uninstalled|non-?existent)\\b',
    '\\bnot\\s+(?:be\\s+)?(?:installed|found|available|present|on\\s+this\\s+(?:machine|host|system))\\b',
    '\\b(?:does|do|did)\\s+not\\s+exist\\b',
    "\\b(?:doesn't|don't|didn't)\\s+exist\\b",
    "\\b(?:cannot|can\\s*not|can't|could\\s+not|couldn't|unable\\s+to|failed\\s+to)\\s+(?:find|locate)\\b",
    '\\bno\\s+(?:such\\s+)?(?:installed\\s+)?(?:symbol\\s+)?librar(?:y|ies)\\b',
    '\\breduced\\s+(?:symbol\\s+)?librar(?:y|ies)\\b',
    '\\b(?:environmental|library)\\s+gap\\b',
  ].join('|'),
  'i',
);

const POSITIVE_RESOLUTION_RE = /\b(?:resolves?|is\s+installed|are\s+installed|is\s+available|are\s+available|is\s+present|are\s+present)\b/i;

const LIBRARY_STOP_WORDS = new Set([
  'a', 'all', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'both', 'by',
  'called', 'can', 'cannot', 'completely', 'could', 'did', 'do', 'does', 'either',
  'entire', 'entirely', 'environmental', 'exist', 'exists', 'for', 'found', 'from',
  'full', 'gap', 'global', 'has', 'have', 'here', 'host', 'in', 'including',
  'install', 'installed', 'into', 'is', 'kicad', 'lack', 'lacks', 'libraries',
  'library', 'local', 'machine', 'missing', 'named', 'neither', 'no', 'none',
  'nor', 'not', 'of', 'on', 'only', 'or', 'our', 'package', 'packages', 'present',
  'project', 'reduced', 'required', 'set', 'some', 'standard', 'stock', 'such',
  'symbol', 'symbols', 'system', 'that', 'the', 'their', 'these', 'this', 'those',
  'to', 'totally', 'unavailable', 'uninstalled', 'verified', 'was', 'were',
  'whole', 'with', 'without',
]);

interface AbsenceClause {
  text: string;
  inheritedLibraryAbsence: boolean;
}

/** Split claim text into clauses and keep only those stating an absence/unavailability claim. */
function extractAbsenceClauses(text: string): AbsenceClause[] {
  const out: AbsenceClause[] = [];
  let listInheritsAbsence = false;
  let listInheritsLibraryAbsence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      listInheritsAbsence = false;
      listInheritsLibraryAbsence = false;
      continue;
    }
    const isListItem = /^(?:[-*•]|\d+[.)])\s+/.test(trimmed);
    const clauses = trimmed.split(/(?:[.!?;]\s+|\s+(?:but|while|whereas|although|though)\s+)/i);
    for (const clause of clauses) {
      const c = clause.trim();
      if (!c) continue;
      if (ABSENCE_CUE_RE.test(c)) {
        out.push({ text: c, inheritedLibraryAbsence: false });
      } else if (isListItem && listInheritsAbsence && !POSITIVE_RESOLUTION_RE.test(c)) {
        out.push({ text: c, inheritedLibraryAbsence: listInheritsLibraryAbsence });
      }
    }
    if (trimmed.endsWith(':') && ABSENCE_CUE_RE.test(trimmed)) {
      listInheritsAbsence = true;
      listInheritsLibraryAbsence = LIBRARY_ABSENCE_CUE_RE.test(trimmed);
    } else if (!isListItem) {
      listInheritsAbsence = false;
      listInheritsLibraryAbsence = false;
    }
  }
  return out;
}

function splitLibraryListTokens(raw: string): string[] {
  const cleaned = raw.replace(/\[[^\]]*\]/g, ' ');
  const tokens: string[] = [];
  for (const part of cleaned.split(/(?:,|\/|&|\band\b|\bor\b|\s+)/i)) {
    const tok = part.replace(/^[`"'([{\s]+|[`"')\]}.,:;!?\s]+$/g, '').replace(/\.kicad_sym$/i, '');
    if (!tok || !/[A-Za-z]/.test(tok)) continue;
    if (!/^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/.test(tok)) continue;
    if (LIBRARY_STOP_WORDS.has(tok.toLowerCase()) || NON_LIB_PREFIXES.has(tok.toLowerCase())) continue;
    if (!tokens.includes(tok)) tokens.push(tok);
  }
  return tokens;
}

/** Extract library nicknames that an absence clause claims are themselves missing/uninstalled. */
function extractClaimedMissingLibraries(clause: string, inheritedLibraryAbsence = false): string[] {
  const libs: string[] = [];
  const add = (tok: string): void => {
    if (!libs.includes(tok)) libs.push(tok);
  };
  const hasLibAbsenceCue = inheritedLibraryAbsence || LIBRARY_ABSENCE_CUE_RE.test(clause);
  if (!hasLibAbsenceCue) return libs;

  // Explicit `<Lib>.kicad_sym` mentions in a library-absence clause (unless preceded by "in/from"
  // or part of a `<Lib>.kicad_sym:<Name>` lib_id token).
  for (const m of clause.matchAll(/[`"']?([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)\.kicad_sym\b/gi)) {
    const start = m.index ?? 0;
    const before = clause.slice(0, start);
    const after = clause.slice(start + m[0].length);
    if (after.startsWith(':')) continue;
    if (/\b(?:in|from|inside|within|into)\s+(?:the\s+)?$/i.test(before)) continue;
    const lib = m[1]!;
    if (/[A-Za-z]/.test(lib) && !LIBRARY_STOP_WORDS.has(lib.toLowerCase())) add(lib);
  }

  // `<list> [symbol] library/libraries`, skipping location phrases ("in the Audio library")
  // and containment predicates ("Audio library lacks X").
  const beforeNounRe =
    /([`"']?[A-Za-z0-9_][A-Za-z0-9_.-]*[`"']?(?:\s*(?:,|\/|&|\band\b|\bor\b)\s*[`"']?[A-Za-z0-9_][A-Za-z0-9_.-]*[`"']?)*)\s+(?:symbol\s+)?librar(?:y|ies)\b/gi;
  for (const m of clause.matchAll(beforeNounRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const after = clause.slice(end);
    if (
      /^\s+(?:lacks?|has\s+no|have\s+no|(?:does|do|did)\s+not\s+(?:have|contain|include)|(?:doesn't|don't|didn't)\s+(?:have|contain|include))\b/i.test(
        after,
      )
    ) {
      continue;
    }
    const before = clause.slice(0, start);
    if (/\b(?:in|from|inside|within|into)\s+(?:(?:the|any|either|both|installed|stock|kicad)\s+)*$/i.test(before)) {
      continue;
    }
    for (const tok of splitLibraryListTokens(m[1]!)) add(tok);
  }

  // `[symbol] library/libraries [: / named / including] <list>`
  const afterNounRe =
    /\b(?:symbol\s+)?librar(?:y|ies)\s*(?::|\bnamed\b|\bcalled\b|\bsuch\s+as\b|\bincluding\b)?\s*((?:[`"']?[A-Za-z0-9_][A-Za-z0-9_.-]*[`"']?(?:\s*(?:,|\/|&|\band\b|\bor\b)\s*[`"']?[A-Za-z0-9_][A-Za-z0-9_.-]*[`"']?)*))/gi;
  for (const m of clause.matchAll(afterNounRe)) {
    for (const tok of splitLibraryListTokens(m[1]!)) add(tok);
  }

  return libs;
}

/** Extract bare symbol identifiers in clauses that explicitly claim symbols/lib_ids are absent. */
function extractBareSymbolClaims(clause: string, claimedLibIds: ReadonlySet<string>): string[] {
  if (!/\b(?:symbols?|lib_ids?|kicad_sym)\b/i.test(clause)) return [];
  // Strip already-extracted Lib:Name spans and .kicad_sym filenames so their halves aren't re-probed.
  const stripped = clause
    .replace(LIB_ID_RE, ' ')
    .replace(/\b[A-Za-z0-9_.-]+\.kicad_sym\b/gi, ' ');
  const alreadyNames = new Set([...claimedLibIds].map((id) => id.slice(id.indexOf(':') + 1).toLowerCase()));
  const out: string[] = [];
  for (const m of stripped.matchAll(/[`"']([A-Za-z][A-Za-z0-9_.+-]{2,})[`"']|\b([A-Za-z][A-Za-z0-9_.+-]{3,})\b/g)) {
    const raw = (m[1] ?? m[2] ?? '').replace(/\.+$/, '');
    if (raw.length < 4) continue;
    // Unquoted tokens must look like part/symbol identifiers (carry a digit or underscore),
    // never plain English words or lowercase dot-path constraint keys.
    const wasQuoted = m[1] !== undefined;
    if (!wasQuoted && !/[0-9_]/.test(raw)) continue;
    if (/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/.test(raw)) continue; // constraint key e.g. power.sleep_current_uA
    if (/^[A-Za-z]{1,3}\d+[A-Za-z]?$/.test(raw) && raw.length <= 4) continue; // short refdes e.g. U1, R12
    if (/^\d+(?:\.\d+)?[A-Za-z]+$/.test(raw)) continue; // unit value e.g. 100nF
    if (LIBRARY_STOP_WORDS.has(raw.toLowerCase()) || alreadyNames.has(raw.toLowerCase())) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

/**Distinctive part-like tokens anywhere in the text, used to surface the most relevant
 * symbols first when a whole library is falsely claimed missing. */
function partHintsFromText(text: string): string[] {
  const hints: string[] = [];
  for (const m of text.matchAll(/\b([A-Za-z]{2,}[A-Za-z0-9_+-]*\d[A-Za-z0-9_+-]*)\b/g)) {
    const tok = m[1]!;
    if (tok.length >= 3 && !/^[A-Za-z]{1,2}\d+$/.test(tok) && !hints.includes(tok)) hints.push(tok);
  }
  return hints.slice(0, 8);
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
  if (!text || !text.trim()) return { contradictions: [] };
  const clauses = extractAbsenceClauses(text);
  if (!clauses.length) return { contradictions: [] };

  const claimedLibIds: Array<{ raw: string; lib: string; name: string }> = [];
  const seenLibIds = new Set<string>();
  const claimedLibs: string[] = [];
  for (const { text: clause, inheritedLibraryAbsence } of clauses) {
    for (const m of clause.matchAll(LIB_ID_RE)) {
      const rawLib = m[1]!;
      const lib = rawLib.replace(/\.kicad_sym$/i, '');
      const name = m[2]!.replace(/\.+$/, '');
      if (!/[A-Za-z]/.test(lib) || !/[A-Za-z]/.test(name) || NON_LIB_PREFIXES.has(lib.toLowerCase())) continue;
      const key = `${lib}:${name}`;
      if (!seenLibIds.has(key)) {
        seenLibIds.add(key);
        claimedLibIds.push({ raw: `${rawLib}:${name}`, lib, name });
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

  const partHints = partHintsFromText(text);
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
