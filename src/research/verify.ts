/**
 * `parts verify`: check parts against sources and write the verification
 * record (add-part-verification D1, D16, D19, D22 to D24).
 *
 * This step implements the keyless web check end to end with an injected
 * finder; the supplier sources and the provider finder sessions plug into
 * the same flow later. Online, per part:
 *
 *   1. re-fetch every URL the part's current record cites, before the finder
 *      runs, and replace a URL's facts only from its re-fetch (a URL that
 *      could not be re-fetched keeps its facts and is named) — so asking the
 *      model again cannot clear a mismatch (D24);
 *   2. run the finder, fetch and prove its new candidates;
 *   3. keep at most 8 URLs, dropping the oldest without a mismatch first;
 *   4. recompute verdicts, status and web result with the run's `asOf`.
 *
 * `--offline` replays every recorded page from the local store with the same
 * proof code and makes no network or LLM call (D24, D8), so an online run
 * and its offline replay write byte-identical records.
 *
 * This module reaches the network (through the checker), so the offline
 * paths must not import it; they read the record through record.ts.
 */
import path from 'node:path';
import { loadConfig } from '../config.js';
import { MANIFEST_FILENAME } from '../kicad/parts/manifest.js';
import { loadManifest, invalidManifestDetail } from '../kicad/parts/resolve.js';
import { TOOL_NAME, TOOL_VERSION } from '../util/version.js';
import { parseAsOf, rfc3339, systemNow } from './clock.js';
import { EvidenceStore } from './evidence.js';
import { WebEvidenceRun, type WebEvidenceOptions } from './net.js';
import { currentPolicy } from './policy.js';
import {
  computeOutcome,
  findRecord,
  readRecordFile,
  recordFileSha256,
  recordPath,
  withAlternates,
  writeRecordFile,
  type Fact,
  type Lookup,
  type Outcome,
  type QueryCandidate,
  type Verdict,
  type VerificationFile,
  type VerificationRecord,
} from './record.js';
import { selectTargets, targetKey, targetsOf, wantedFields, type VerifyTarget } from './target.js';
import { fetchUrl, lcscNote, proveFetched, type FetchedUrl, type WebLookup } from './web/checker.js';
import { MAX_URLS_PER_PART, finderInput, runFinder, type Finder } from './web/finder.js';
import { pageFailure, provePage, type CheckedCandidate } from './web/page.js';
import type { WebCandidate } from './web/prove.js';

/** Default cap on the parts the finder searches in one run (D25). */
export const DEFAULT_WEB_LIMIT = 25;

/** The sources this version can run. Supplier sources land in a later step. */
export const SUPPORTED_SOURCES = ['web'] as const;

/** The providers whose search the finder will use (D20). */
export const SEARCH_PROVIDERS = ['anthropic', 'openai (Responses API)', 'claude-code', 'codex'] as const;

/** A usage or configuration error: exit 2, nothing written. */
export class VerifyUsageError extends Error {}

export interface VerifyOptions {
  repoRoot: string;
  /** Refs or component ids; empty for every part. */
  names?: readonly string[];
  /** `--source`: limit the run to these sources. */
  sources?: readonly string[];
  web?: boolean;
  offline?: boolean;
  webLimit?: number;
  /** `--as-of`, as given on the command line. */
  asOf?: string;
  strict?: boolean;
  dryRun?: boolean;
  /** The finder session; null or absent when no configured provider can search. */
  finder?: Finder | null;
  /** Network dependencies and limits (tests point the transport at a local server). */
  net?: WebEvidenceOptions;
  now?: () => number;
  /** Literal credential values; default from the environment. */
  secrets?: () => readonly string[];
  /** Progress lines (the privacy notice before a web run, D25). */
  log?: (line: string) => void;
}

/** One web verdict as the output lists it: the proof link (D23). */
export interface WebProofLine {
  field: string;
  result: Verdict['result'];
  url?: string;
  quote?: string;
  raw?: string;
  reason?: string;
  detail?: string;
  accepted?: boolean;
}

export interface VerifiedPart {
  component: string;
  alternate?: string;
  refs: string[];
  status: VerificationRecord['status'];
  reasons: string[];
  web?: VerificationRecord['web'];
  webProofs: WebProofLine[];
  /** Why this part was not checked this run, when it was not. */
  skipped?: 'quota' | 'verified' | 'stale' | 'no-record';
  notes: string[];
}

export interface VerifyResult {
  exitCode: 0 | 1;
  recordPath: string;
  written: boolean;
  offline: boolean;
  asOf: string | null;
  /** The provider and model the finder used, when it ran. */
  finder: Finder['id'] | null;
  parts: VerifiedPart[];
  /** Refs the manifest has that cannot be verified, with why. */
  unverifiable: { ref: string; reason: string }[];
  notes: string[];
  /** SHA-256 of the record file's RFC 8785 form, after this run (D10). */
  verificationSha256: string;
}

// ---- web entries: one per URL, plus at most one finder entry ----

interface WebEntry {
  lookup: Lookup;
  proofs: CheckedProof[];
}

/** A proof as the record holds it: a verdict plus its fact (or none). */
interface CheckedProof {
  field: string;
  url?: string;
  result: Verdict['result'];
  reason?: string;
  detail?: string;
  fact?: Fact;
}

const isWeb = (l: Lookup): boolean => l.source === 'web';
const urlOf = (l: Lookup): string | undefined => (typeof l.query.url === 'string' ? l.query.url : undefined);
const candidatesOf = (l: Lookup): QueryCandidate[] => (Array.isArray(l.query.candidates) ? (l.query.candidates as QueryCandidate[]) : []);
const asWebCandidates = (url: string, cands: readonly QueryCandidate[]): WebCandidate[] => cands.map((c) => ({ field: c.field, url, quote: c.quote }));

function toProof(p: CheckedCandidate): CheckedProof {
  return {
    field: p.field,
    url: p.url,
    result: p.result,
    ...(p.reason !== undefined ? { reason: p.reason } : {}),
    ...(p.detail !== undefined ? { detail: p.detail } : {}),
    ...(p.fact ? { fact: p.fact as unknown as Fact } : {}),
  };
}

/** The record lookup for one fetched URL and the candidates pinned to it. */
function lookupOf(l: WebLookup, cands: readonly QueryCandidate[], finder: Finder['id'] | undefined): Lookup {
  return {
    source: 'web',
    query: { url: l.url, candidates: cands.map((c) => ({ field: c.field, quote: c.quote })) },
    ...(finder ? { finder } : {}),
    status: l.status,
    ...(l.evidence ? { evidence: l.evidence } : {}),
    ...(l.contentType !== undefined && l.evidence ? { contentType: l.contentType } : {}),
    ...(l.retrievedAt ? { retrievedAt: l.retrievedAt } : {}),
    ...(l.finalUrl ? { finalUrl: l.finalUrl } : {}),
    ...(l.reason ? { reason: l.reason } : {}),
    ...(l.detail ? { detail: l.detail } : {}),
  };
}

/** The finder entry of a part whose finder answered nothing usable twice (D20). */
function finderInvalidEntry(t: VerifyTarget, finder: Finder['id'], error: string): WebEntry {
  const fields = wantedFields(t);
  const detail = `the finder's answer failed the schema twice: ${error}`;
  return {
    lookup: { source: 'web', query: { fields }, finder, status: null, reason: 'finder-invalid', detail },
    proofs: fields.map((field) => ({ field, result: 'unknown' as const, reason: 'finder-invalid', detail })),
  };
}

/** The web entries a record holds, rebuilt from its lookups, verdicts and facts. */
function webEntriesOf(rec: VerificationRecord | undefined): WebEntry[] {
  if (!rec) return [];
  const entries: WebEntry[] = [];
  for (const l of rec.lookups.filter(isWeb)) {
    const url = urlOf(l);
    const proofs = rec.verdicts
      .filter((v) => v.source === 'web' && v.url === url)
      .map((v): CheckedProof => ({
        field: v.field,
        ...(url !== undefined ? { url } : {}),
        result: v.result,
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
        ...(v.detail !== undefined ? { detail: v.detail } : {}),
        ...(v.facts.length ? { fact: rec.facts[v.facts[0]!] } : {}),
      }));
    entries.push({ lookup: l, proofs });
  }
  return entries;
}

/** Keep at most MAX_URLS_PER_PART URL entries: drop the oldest with no mismatch first, never one with a mismatch (D24). */
function capEntries(entries: WebEntry[], notes: string[]): WebEntry[] {
  const urls = entries.filter((e) => urlOf(e.lookup) !== undefined);
  if (urls.length <= MAX_URLS_PER_PART) return entries;
  const droppable = urls
    .filter((e) => !e.proofs.some((p) => p.result === 'mismatch'))
    .sort((a, b) => (a.lookup.retrievedAt ?? '').localeCompare(b.lookup.retrievedAt ?? '') || (urlOf(a.lookup)! < urlOf(b.lookup)! ? -1 : 1));
  const drop = new Set(droppable.slice(0, urls.length - MAX_URLS_PER_PART));
  for (const e of drop) notes.push(`dropped ${urlOf(e.lookup)}: a part keeps at most ${MAX_URLS_PER_PART} pages, and this one held no mismatch`);
  return entries.filter((e) => !drop.has(e));
}

/**
 * Build a record: the non-web lookups, facts and verdicts kept from `base`,
 * then the web entries, lookups in URL order (the finder entry last) and
 * verdicts in field then URL order, facts in the order their verdicts cite them.
 */
function buildRecord(t: VerifyTarget, base: VerificationRecord | undefined, entries: readonly WebEntry[], asOf: string, tool: VerificationRecord['tool']): VerificationRecord {
  const facts: Fact[] = [];
  const verdicts: Verdict[] = [];
  const lookups: Lookup[] = [];
  if (base) {
    lookups.push(...base.lookups.filter((l) => !isWeb(l)));
    for (const v of base.verdicts.filter((x) => x.source !== 'web')) {
      const idx = v.facts.map((i) => facts.push(base.facts[i]!) - 1);
      const { accepted: _a, ...plain } = v;
      verdicts.push({ ...plain, facts: idx });
    }
  }
  const sorted = [...entries].sort((a, b) => {
    const ua = urlOf(a.lookup);
    const ub = urlOf(b.lookup);
    if (ua === undefined) return ub === undefined ? 0 : 1;
    if (ub === undefined) return -1;
    return ua < ub ? -1 : ua > ub ? 1 : 0;
  });
  lookups.push(...sorted.map((e) => e.lookup));
  const webProofs = sorted.flatMap((e) => e.proofs);
  const fieldRank = (f: string): number => {
    const i = t.required.indexOf(f);
    return i < 0 ? t.required.length : i;
  };
  webProofs.sort((a, b) => fieldRank(a.field) - fieldRank(b.field) || (a.field < b.field ? -1 : a.field > b.field ? 1 : 0) || (a.url ?? '\uffff').localeCompare(b.url ?? '\uffff'));
  for (const p of webProofs) {
    const idx = p.fact ? [facts.push(p.fact) - 1] : [];
    verdicts.push({
      field: p.field,
      source: 'web',
      ...(p.url !== undefined ? { url: p.url } : {}),
      result: p.result,
      ...(p.reason !== undefined ? { reason: p.reason } : {}),
      ...(p.detail !== undefined ? { detail: p.detail } : {}),
      facts: idx,
    });
  }
  return {
    component: t.component,
    ...(t.alternate !== undefined ? { alternate: t.alternate } : {}),
    inputDigest: t.inputDigest,
    policy: currentPolicy(),
    asOf,
    tool,
    lookups,
    facts,
    verdicts,
    // placeholders: every gate recomputes these; set below for readers of the file
    status: 'UNCONFIRMED',
    reasons: [],
  };
}

// ---- online web check of one target ----

/** Refusals and statuses that mean "not re-fetched": the URL keeps its earlier facts (D24). */
const NOT_REFETCHED = new Set(['network', 'timeout', 'quota']);
const notRefetched = (f: FetchedUrl): boolean => (f.refused !== undefined && NOT_REFETCHED.has(f.refused)) || (f.lookup.status !== null && f.lookup.status >= 500);

interface WebRunDeps {
  net: WebEvidenceRun;
  store: EvidenceStore;
  finder: Finder;
}

async function webCheckTarget(t: VerifyTarget, prior: readonly WebEntry[], deps: WebRunDeps, notes: string[]): Promise<{ entries: WebEntry[]; finder: Finder['id'] }> {
  const entries = new Map<string, WebEntry>();
  const fetched = new Map<string, FetchedUrl>();

  // 1. re-fetch every recorded URL first
  for (const old of prior) {
    const url = urlOf(old.lookup);
    if (url === undefined) continue; // an earlier finder-invalid entry: the finder runs again below
    const cands = candidatesOf(old.lookup);
    const f = await fetchUrl(url, [...new Set(cands.map((c) => c.field))], { net: deps.net, store: deps.store });
    if (notRefetched(f)) {
      entries.set(url, old);
      notes.push(`kept ${url} as recorded: it could not be re-fetched (${f.lookup.reason ?? `HTTP ${f.lookup.status}`})`);
      continue;
    }
    fetched.set(url, f);
    const proved = proveFetched(t, asWebCandidates(url, cands), f);
    const entry: WebEntry = { lookup: lookupOf(proved.lookup, cands, old.lookup.finder), proofs: proved.proofs.map(toProof) };
    for (const before of old.proofs.filter((p) => p.fact)) {
      const now = entry.proofs.find((p) => p.field === before.field && p.fact);
      if (!now) notes.push(`the page changed: ${url} no longer supports its ${before.field} fact (${entry.proofs.find((p) => p.field === before.field)?.reason ?? 'not read'}); that fact is dropped`);
    }
    entries.set(url, entry);
  }

  // 2. the finder's new candidates
  const run = await runFinder(deps.finder, finderInput(t));
  if (!run.ok) {
    const invalid = finderInvalidEntry(t, run.finder, run.error);
    notes.push(`the finder's answer for ${t.component}${t.alternate ? ` (alternate ${t.alternate})` : ''} failed its schema twice (${run.error}); every web field is unknown (finder-invalid)`);
    return { entries: [...entries.values(), invalid], finder: run.finder };
  }
  const byUrl = new Map<string, QueryCandidate[]>();
  for (const c of run.candidates) byUrl.set(c.url, [...(byUrl.get(c.url) ?? []), { field: c.field, quote: c.quote }]);
  for (const [url, newCands] of byUrl) {
    const existing = entries.get(url);
    if (existing) {
      const have = candidatesOf(existing.lookup);
      const added = newCands.filter((c) => !have.some((h) => h.field === c.field && h.quote === c.quote));
      if (!added.length) continue;
      const f = fetched.get(url);
      if (!f) {
        notes.push(`${url} was proposed again for ${added.map((c) => c.field).join(', ')}, but it could not be re-fetched this run; those candidates wait for the next run`);
        continue;
      }
      const all = [...have, ...added];
      const proved = proveFetched(t, asWebCandidates(url, all), f);
      entries.set(url, { lookup: lookupOf(proved.lookup, all, existing.lookup.finder ?? run.finder), proofs: proved.proofs.map(toProof) });
      continue;
    }
    const f = await fetchUrl(url, [...new Set(newCands.map((c) => c.field))], { net: deps.net, store: deps.store });
    const proved = proveFetched(t, asWebCandidates(url, newCands), f);
    entries.set(url, { lookup: lookupOf(proved.lookup, newCands, run.finder), proofs: proved.proofs.map(toProof) });
  }
  return { entries: capEntries([...entries.values()], notes), finder: run.finder };
}

// ---- offline replay of one record ----

async function replayWeb(t: VerifyTarget, rec: VerificationRecord, store: EvidenceStore): Promise<WebEntry[]> {
  const out: WebEntry[] = [];
  for (const l of rec.lookups.filter(isWeb)) {
    const url = urlOf(l);
    if (url === undefined) {
      // a finder-invalid entry is an input: replayed as recorded
      const fields = Array.isArray(l.query.fields) ? (l.query.fields as string[]) : [];
      out.push({ lookup: l, proofs: fields.map((field) => ({ field, result: 'unknown', reason: l.reason ?? 'finder-invalid', ...(l.detail ? { detail: l.detail } : {}) })) });
      continue;
    }
    const cands = asWebCandidates(url, candidatesOf(l));
    if (!l.evidence || l.status === null) {
      out.push({ lookup: l, proofs: pageFailure(cands, url, l.reason ?? 'unreadable', l.detail ?? 'the page was not read').map(toProof) });
      continue;
    }
    if (l.reason === 'evidence-refused') {
      out.push({ lookup: l, proofs: pageFailure(cands, url, l.reason, l.detail ?? '').map(toProof) });
      continue;
    }
    const read = await store.read(l.evidence);
    if (!read.ok) {
      const detail = read.reason === 'evidence-missing' ? `the local store has no object ${l.evidence}` : `the stored object ${l.evidence} no longer hashes to its name`;
      out.push({ lookup: l, proofs: pageFailure(cands, url, read.reason, detail).map(toProof) });
      continue;
    }
    const proved = provePage(t, cands, { url, status: l.status, contentType: l.contentType ?? '', body: read.body, evidence: l.evidence });
    out.push({ lookup: l, proofs: proved.proofs.map(toProof) });
  }
  return out;
}

// ---- output ----

function webProofLines(rec: VerificationRecord, verdicts: readonly Verdict[]): WebProofLine[] {
  return verdicts
    .filter((v) => v.source === 'web')
    .map((v) => {
      const fact = v.facts.length ? rec.facts[v.facts[0]!] : undefined;
      const quote = fact && typeof fact.locator.quote === 'string' ? fact.locator.quote : undefined;
      return {
        field: v.field,
        result: v.result,
        ...(v.url !== undefined ? { url: v.url } : {}),
        ...(quote !== undefined ? { quote } : {}),
        ...(fact?.raw !== undefined ? { raw: fact.raw } : {}),
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
        ...(v.detail !== undefined ? { detail: v.detail } : {}),
        ...(v.accepted !== undefined ? { accepted: true } : {}),
      };
    });
}

// ---- the command ----

export async function runPartsVerify(opts: VerifyOptions): Promise<VerifyResult> {
  const now = opts.now ?? systemNow;
  const config = await loadConfig(opts.repoRoot);
  const recFile = recordPath(opts.repoRoot, config.docs);
  const recRel = path.relative(opts.repoRoot, recFile);
  const sources = opts.sources?.length ? [...new Set(opts.sources)] : null;

  if (opts.offline && opts.web) throw new VerifyUsageError('--offline and --web cannot be combined: the web check\'s finder needs the network; `--offline` replays the web evidence already recorded');
  for (const s of sources ?? []) {
    if (!(SUPPORTED_SOURCES as readonly string[]).includes(s)) throw new VerifyUsageError(`source "${s}" is not available in this version; available: ${SUPPORTED_SOURCES.join(', ')} (the supplier sources lcsc, jlcpcb and digikey come later)`);
  }
  const web = !!opts.web || (sources?.includes('web') ?? false);
  if (!opts.offline && !web) {
    throw new VerifyUsageError(
      'no source to check against: no supplier source is available in this version, so an online run needs the keyless web check (`copperhead parts verify --web`). ' +
        'It asks an LLM with web search where each field is stated and proves every quote itself; results are advisory. `--offline` replays what is already recorded.',
    );
  }
  if (web && !opts.offline && !opts.finder) {
    throw new VerifyUsageError(
      `--web needs a provider that can search the web, and none is available here: the finder sessions for ${SEARCH_PROVIDERS.join(', ')} are not part of this version yet. Nothing was written.`,
    );
  }
  let asOfGiven: string | null = null;
  if (opts.asOf !== undefined) {
    asOfGiven = parseAsOf(opts.asOf);
    if (!asOfGiven) throw new VerifyUsageError(`--as-of "${opts.asOf}" is not a date; write it like 2026-12-24 or 2026-12-24T10:00:00Z`);
  }
  const webLimit = opts.webLimit ?? DEFAULT_WEB_LIMIT;
  if (!Number.isInteger(webLimit) || webLimit < 1) throw new VerifyUsageError(`--web-limit must be a whole number of parts, 1 or more`);

  const loaded = await loadManifest(path.join(opts.repoRoot, config.docs));
  const manifestRel = path.join(config.docs, MANIFEST_FILENAME);
  if (loaded.state === 'absent') throw new VerifyUsageError(`no ${manifestRel}; \`copperhead parts import\` creates it from BOM.md`);
  if (loaded.state === 'invalid') throw new VerifyUsageError(`${manifestRel} is not a valid parts manifest: ${invalidManifestDetail(loaded.findings)}`);
  if (loaded.manifest.version < 2) throw new VerifyUsageError(`${manifestRel} is version 1, which has no structured part data to verify; \`copperhead parts import\` upgrades it`);

  const { targets, skipped } = targetsOf(loaded.manifest);
  const { selected, unknown } = selectTargets(targets, opts.names ?? []);
  if (unknown.length) throw new VerifyUsageError(`not in ${manifestRel} as a verifiable ref or component: ${unknown.join(', ')}`);

  const file: VerificationFile = await readRecordFile(recFile).catch((err: Error) => {
    throw new VerifyUsageError(err.message);
  });
  const store = new EvidenceStore(opts.repoRoot, opts.secrets ? { secrets: opts.secrets } : {});
  const tool = { name: TOOL_NAME, version: TOOL_VERSION };
  const runAsOf = asOfGiven ?? (opts.offline ? null : rfc3339(now()));
  const notes: string[] = [];
  const parts = new Map<string, VerifiedPart>();
  const written = new Map<string, VerificationRecord>();
  let finderId: Finder['id'] | null = null;

  const partOf = (t: VerifyTarget): VerifiedPart => {
    const k = targetKey(t);
    let p = parts.get(k);
    if (!p) {
      p = { component: t.component, ...(t.alternate !== undefined ? { alternate: t.alternate } : {}), refs: t.refs, status: 'UNCONFIRMED', reasons: [], webProofs: [], notes: [] };
      parts.set(k, p);
    }
    return p;
  };

  if (opts.offline) {
    for (const t of selected) {
      const rec = findRecord(file, t);
      const part = partOf(t);
      if (!rec) {
        part.skipped = 'no-record';
        part.reasons = ['no-source'];
        continue;
      }
      if (rec.inputDigest !== t.inputDigest) {
        part.skipped = 'stale';
        part.notes.push(`the record is stale: ${t.component}'s part data changed since it was verified; a fresh online run re-verifies it`);
        continue;
      }
      const entries = await replayWeb(t, rec, store);
      written.set(targetKey(t), buildRecord(t, rec, entries, asOfGiven ?? rec.asOf, rec.tool));
    }
  } else {
    const f = opts.finder!;
    opts.log?.(`web check: each part's identity (MPN, manufacturer, supplier numbers) goes to ${f.id.provider} (${f.id.model}) and its search engine; nothing else from this repo is sent`);
    const net = new WebEvidenceRun({ ...(opts.secrets ? { secrets: opts.secrets } : {}), now, ...opts.net });
    try {
      // parts never checked go first, then the longest-unchecked, so a run cut short by --web-limit continues on the next one
      const lastChecked = (t: VerifyTarget): string => findRecord(file, t)?.asOf ?? '';
      const order = [...selected].sort((a, b) => (lastChecked(a) < lastChecked(b) ? -1 : lastChecked(a) > lastChecked(b) ? 1 : 0));
      const searched = new Set<string>();
      for (const t of order) {
        const part = partOf(t);
        const old = findRecord(file, t);
        const current = old && old.inputDigest === t.inputDigest ? old : undefined;
        if (old && !current) part.notes.push(`${t.component}'s part data changed since its last verification: its earlier ${[...new Set(old.lookups.map((l) => l.source))].join(', ') || 'record'} evidence is dropped`);
        const before = current ? computeOutcome(current, t, file.acceptances) : null;
        if (before?.status === 'VERIFIED') {
          part.skipped = 'verified';
          part.notes.push(`${t.component} is VERIFIED by a supplier source; the web check does not search it`);
          continue;
        }
        if (!searched.has(t.component) && searched.size >= webLimit) {
          part.skipped = 'quota';
          part.reasons = ['quota'];
          continue;
        }
        searched.add(t.component);
        const res = await webCheckTarget(t, webEntriesOf(current), { net, store, finder: f }, part.notes);
        finderId = res.finder;
        const note = lcscNote(t);
        if (note) part.notes.push(note);
        written.set(targetKey(t), buildRecord(t, current, res.entries, runAsOf!, tool));
      }
    } finally {
      net.close();
    }
  }

  // merge, then compute and store every touched component's outcome, alternates included
  const merged = new Map(file.records.map((r) => [targetKey(r), r] as const));
  for (const [k, r] of written) merged.set(k, r);
  const out: VerificationFile = { records: [...merged.values()], acceptances: file.acceptances };
  const touched = new Set([...written.values()].map((r) => r.component));
  const byKey = new Map(targets.map((t) => [targetKey(t), t] as const));
  const outcomes = new Map<string, Outcome>();
  for (const r of out.records) {
    if (!touched.has(r.component)) continue;
    const t = byKey.get(targetKey(r));
    if (!t || t.inputDigest !== r.inputDigest) continue; // a stale or orphaned record keeps what it says
    outcomes.set(targetKey(r), computeOutcome(r, t, out.acceptances));
  }
  out.records = out.records.map((r) => {
    const own = outcomes.get(targetKey(r));
    if (!own) return r;
    const final = r.alternate === undefined ? withAlternates(own, out.records.filter((a) => a.component === r.component && a.alternate !== undefined).map((a) => outcomes.get(targetKey(a))).filter((o): o is Outcome => !!o)) : own;
    return { ...r, status: final.status, reasons: final.reasons, ...(final.web ? { web: final.web } : { web: undefined }) };
  });

  for (const t of selected) {
    const part = partOf(t);
    const r = out.records.find((x) => targetKey(x) === targetKey(t));
    if (r && !part.skipped) {
      part.status = r.status;
      part.reasons = r.reasons;
      if (r.web) part.web = r.web;
      part.webProofs = webProofLines(r, outcomes.get(targetKey(t))?.verdicts ?? r.verdicts);
    } else if (r && part.skipped === 'verified') {
      part.status = r.status;
      part.reasons = r.reasons;
    }
  }

  const willWrite = !opts.dryRun && written.size > 0;
  if (willWrite) await writeRecordFile(recFile, out, opts.secrets?.());
  const list = selected.map(partOf);
  const failing = list.some((p) => p.status === 'CONFLICT' || p.web === 'WEB-MISMATCH') || (opts.strict && list.some((p) => p.status === 'UNCONFIRMED'));
  return {
    exitCode: failing ? 1 : 0,
    recordPath: recRel,
    written: willWrite,
    offline: !!opts.offline,
    asOf: runAsOf,
    finder: finderId,
    parts: list,
    unverifiable: skipped,
    notes,
    verificationSha256: recordFileSha256(willWrite || opts.dryRun ? out : file),
  };
}
