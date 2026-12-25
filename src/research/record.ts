/**
 * The committed verification record, `docs/parts.verification.json`
 * (add-part-verification D10, D7, D17, D22, D23).
 *
 * - One record per checked component and per alternate, written in component
 *   id order with each alternate after its component, every object in a
 *   fixed key order and pretty-printed, so re-verifying one part is a diff
 *   inside that part's record. The file's hash is taken over its RFC 8785
 *   form, never over the bytes on disk.
 * - `status`, `reasons` and `web` are computed from the verdicts and the
 *   acceptances, and written for readers; every gate recomputes them and
 *   never trusts the stored values (D11, "Status is recomputed").
 * - The writer fails closed on a secret (D14): a committed file becomes
 *   public, so it is refused rather than redacted.
 *
 * Offline: imports no network code, so `check` and `export` may read it.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, canonicalSha256 } from '../kicad/parts/canonical.js';
import { assertNoSecret } from '../util/redact.js';
import type { Policy } from './policy.js';
import { targetKey } from './target.js';

export const RECORD_FILENAME = 'parts.verification.json';

export type Status = 'VERIFIED' | 'CONFLICT' | 'UNCONFIRMED';
export type WebResult = 'WEB-MATCH' | 'WEB-MISMATCH' | 'WEB-PARTIAL';
export type Result = 'match' | 'mismatch' | 'unknown';

/** A candidate the finder pinned to a URL: the input a web replay re-proves (D24). */
export interface QueryCandidate {
  field: string;
  quote: string;
}

/** One request to a source (D10), or for the web one page and the candidates on it (D23). */
export interface Lookup {
  source: string;
  /** What was asked. For `web`: `{url, candidates}`, or `{fields}` for a finder run that proposed nothing usable. */
  query: Record<string, unknown>;
  /** The provider and model that proposed a web URL; never part of a verdict. */
  finder?: { provider: string; model: string };
  /** The final HTTP status, or null when no response was obtained. */
  status: number | null;
  evidence?: string;
  contentType?: string;
  retrievedAt?: string;
  finalUrl?: string;
  /** Why the lookup proved nothing, when it did not. */
  reason?: string;
  detail?: string;
}

export interface Fact {
  source: string;
  field: string;
  /** The value lexeme as the source wrote it; absent for a verdict-only source. */
  raw?: string;
  value?: number | string;
  locator: Record<string, unknown>;
  evidence: string;
}

export interface Verdict {
  field: string;
  source: string;
  /** For `web`: the page this verdict is about. */
  url?: string;
  result: Result;
  reason?: string;
  detail?: string;
  /** Indexes into the record's `facts`. */
  facts: number[];
  /** Index into the file's `acceptances`, when one covers this mismatch. */
  accepted?: number;
}

export interface VerificationRecord {
  component: string;
  alternate?: string;
  inputDigest: string;
  policy: Policy;
  asOf: string;
  tool: { name: string; version: string };
  lookups: Lookup[];
  facts: Fact[];
  verdicts: Verdict[];
  status: Status;
  reasons: string[];
  web?: WebResult;
}

export interface Acceptance {
  component: string;
  alternate?: string;
  field: string;
  source: string;
  /** Required for `web`: an acceptance binds to one page (D26). */
  url?: string;
  inputDigest: string;
  factDigest: string;
  reason: string;
  acceptedAt: string;
}

export interface VerificationFile {
  records: VerificationRecord[];
  acceptances: Acceptance[];
}

export const emptyFile = (): VerificationFile => ({ records: [], acceptances: [] });

// ---- key order (D10) ----

const FILE_KEYS = ['records', 'acceptances'];
const RECORD_KEYS = ['component', 'alternate', 'inputDigest', 'policy', 'asOf', 'tool', 'lookups', 'facts', 'verdicts', 'status', 'reasons', 'web'];
const POLICY_KEYS = ['version', 'digest'];
const TOOL_KEYS = ['name', 'version'];
const LOOKUP_KEYS = ['source', 'query', 'finder', 'status', 'evidence', 'contentType', 'retrievedAt', 'finalUrl', 'reason', 'detail'];
const QUERY_KEYS = ['url', 'fields', 'candidates'];
const CANDIDATE_KEYS = ['field', 'quote'];
const FINDER_KEYS = ['provider', 'model'];
const FACT_KEYS = ['source', 'field', 'raw', 'value', 'locator', 'evidence'];
const LOCATOR_KEYS = ['kind', 'url', 'pointer', 'select', 'extractor', 'quote', 'offset'];
const EXTRACTOR_KEYS = ['name', 'version'];
const VERDICT_KEYS = ['field', 'source', 'url', 'result', 'reason', 'detail', 'facts', 'accepted'];
const ACCEPTANCE_KEYS = ['component', 'alternate', 'field', 'source', 'url', 'inputDigest', 'factDigest', 'reason', 'acceptedAt'];

/** A copy of `o` with `keys` first in that order, then any other key in sorted order; undefined dropped. */
function ordered(o: Record<string, unknown>, keys: readonly string[], nested: Record<string, (v: unknown) => unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rest = Object.keys(o).filter((k) => !keys.includes(k)).sort();
  for (const k of [...keys, ...rest]) {
    const v = o[k];
    if (v === undefined) continue;
    out[k] = nested[k] ? nested[k](v) : v;
  }
  return out;
}

const obj = (keys: readonly string[], nested?: Record<string, (v: unknown) => unknown>) => (v: unknown) => ordered(v as Record<string, unknown>, keys, nested);
const each = (f: (v: unknown) => unknown) => (v: unknown) => (v as unknown[]).map(f);

const orderLookup = obj(LOOKUP_KEYS, { query: obj(QUERY_KEYS, { candidates: each(obj(CANDIDATE_KEYS)) }), finder: obj(FINDER_KEYS) });
const orderFact = obj(FACT_KEYS, { locator: obj(LOCATOR_KEYS, { extractor: obj(EXTRACTOR_KEYS) }) });
const orderRecord = obj(RECORD_KEYS, {
  policy: obj(POLICY_KEYS),
  tool: obj(TOOL_KEYS),
  lookups: each(orderLookup),
  facts: each(orderFact),
  verdicts: each(obj(VERDICT_KEYS)),
});

/** Records in component id order, each alternate after its component (alternates by MPN). */
export function sortRecords(records: readonly VerificationRecord[]): VerificationRecord[] {
  return [...records].sort((a, b) => {
    if (a.component !== b.component) return a.component < b.component ? -1 : 1;
    if (a.alternate === undefined) return b.alternate === undefined ? 0 : -1;
    if (b.alternate === undefined) return 1;
    return a.alternate < b.alternate ? -1 : a.alternate > b.alternate ? 1 : 0;
  });
}

/** The file's text: pretty-printed, fixed key order, records sorted (D10). */
export function formatRecordFile(file: VerificationFile): string {
  const out = ordered(
    { records: sortRecords(file.records), acceptances: file.acceptances },
    FILE_KEYS,
    { records: each(orderRecord), acceptances: each(obj(ACCEPTANCE_KEYS)) },
  );
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** `verificationSha256`: the SHA-256 of the file's RFC 8785 form (D10). */
export const recordFileSha256 = (file: VerificationFile): string => canonicalSha256(JSON.parse(formatRecordFile(file)));

// ---- reading ----

export class RecordFileError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** Parse the file. A file that is not a record file is an error, never an empty one: losing a CONFLICT by misreading would open the gate. */
export function parseRecordFile(text: string, where = RECORD_FILENAME): VerificationFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new RecordFileError(`${where} is not JSON (${(err as Error).message}); fix or delete it, then rerun \`copperhead parts verify\``);
  }
  if (!isObj(raw) || !Array.isArray(raw.records) || !Array.isArray(raw.acceptances)) {
    throw new RecordFileError(`${where} is not a verification record file: it needs "records" and "acceptances" arrays`);
  }
  raw.records.forEach((r, i) => {
    const at = `${where}: records[${i}]`;
    if (!isObj(r) || !isStr(r.component) || !isStr(r.inputDigest) || !isStr(r.asOf) || !isObj(r.policy) || !Array.isArray(r.lookups) || !Array.isArray(r.facts) || !Array.isArray(r.verdicts)) {
      throw new RecordFileError(`${at} is not a record (it needs component, inputDigest, policy, asOf, lookups, facts and verdicts)`);
    }
    for (const v of r.verdicts as unknown[]) {
      if (!isObj(v) || !isStr(v.field) || !isStr(v.source) || !['match', 'mismatch', 'unknown'].includes(v.result as string) || !Array.isArray(v.facts)) {
        throw new RecordFileError(`${at} (${r.component}) has a verdict that is not {field, source, result, facts}`);
      }
      for (const n of v.facts as unknown[]) {
        if (!Number.isInteger(n) || (n as number) < 0 || (n as number) >= (r.facts as unknown[]).length) throw new RecordFileError(`${at} (${r.component}) has a verdict citing fact ${String(n)}, which does not exist`);
      }
    }
  });
  raw.acceptances.forEach((a, i) => {
    if (!isObj(a) || !isStr(a.component) || !isStr(a.field) || !isStr(a.source) || !isStr(a.inputDigest) || !isStr(a.factDigest) || !isStr(a.reason)) {
      throw new RecordFileError(`${where}: acceptances[${i}] is not an acceptance (it needs component, field, source, inputDigest, factDigest and reason)`);
    }
  });
  return raw as unknown as VerificationFile;
}

export const recordPath = (repoRoot: string, docs: string): string => path.join(repoRoot, docs, RECORD_FILENAME);

export async function readRecordFile(file: string): Promise<VerificationFile> {
  if (!existsSync(file)) return emptyFile();
  return parseRecordFile(await readFile(file, 'utf8'), path.basename(file));
}

/** Write the file through a temp file and a rename; refuse it when it carries a secret (D14). */
export async function writeRecordFile(file: string, data: VerificationFile, secrets?: readonly string[]): Promise<string> {
  const text = formatRecordFile(data);
  assertNoSecret(text, path.basename(file), secrets);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.copperhead-tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return text;
}

// ---- acceptances (D17, D26) ----

/** What an acceptance binds to: the source's value of the field, and for `web` the page too. */
export function factDigest(fact: Pick<Fact, 'source' | 'field' | 'raw'>, url?: string): string {
  return canonicalSha256({ source: fact.source, field: fact.field, raw: fact.raw ?? null, ...(url !== undefined ? { url } : {}) });
}

/**
 * The record's verdicts with `accepted` set where a current acceptance covers
 * the mismatch: same component, alternate, field, source (and URL for the
 * web), same input digest, and the same fact digest. Anything a stored
 * `accepted` said is recomputed, never trusted.
 */
export function applyAcceptances(rec: VerificationRecord, acceptances: readonly Acceptance[]): Verdict[] {
  return rec.verdicts.map((v) => {
    const { accepted: _stored, ...plain } = v;
    if (v.result !== 'mismatch') return plain;
    const fact = v.facts.length ? rec.facts[v.facts[0]!] : undefined;
    if (!fact) return plain;
    const digest = factDigest(fact, v.source === 'web' ? v.url : undefined);
    const i = acceptances.findIndex(
      (a) =>
        a.component === rec.component &&
        a.alternate === rec.alternate &&
        a.field === v.field &&
        a.source === v.source &&
        (v.source !== 'web' || a.url === v.url) &&
        a.inputDigest === rec.inputDigest &&
        a.factDigest === digest,
    );
    return i >= 0 ? { ...plain, accepted: i } : plain;
  });
}

/** Acceptances that cover no current mismatch of a record they name: reported, kept (D17). */
export function lapsedAcceptances(file: VerificationFile): number[] {
  const used = new Set<number>();
  for (const r of file.records) for (const v of applyAcceptances(r, file.acceptances)) if (v.accepted !== undefined) used.add(v.accepted);
  return file.acceptances.map((_, i) => i).filter((i) => !used.has(i));
}

// ---- status (D7) and web result (D22) ----

export interface Outcome {
  status: Status;
  reasons: string[];
  web?: WebResult;
  verdicts: Verdict[];
}

/** The fields a record must match: all required ones for VERIFIED, the web-checkable ones for WEB-MATCH. */
export interface Needs {
  required: readonly string[];
  webRequired: readonly string[];
}

/**
 * A record's own status and web result from its verdicts and the acceptances.
 *
 * Only supplier sources decide VERIFIED and CONFLICT; web verdicts feed the
 * separate web result and never the status (D22).
 */
export function computeOutcome(rec: VerificationRecord, needs: Needs, acceptances: readonly Acceptance[]): Outcome {
  const required = needs.required;
  const verdicts = applyAcceptances(rec, acceptances);
  const supplier = verdicts.filter((v) => v.source !== 'web');
  const web = verdicts.filter((v) => v.source === 'web');
  const supplierLookups = rec.lookups.filter((l) => l.source !== 'web');
  const webLookups = rec.lookups.filter((l) => l.source === 'web');

  let status: Status;
  const reasons = new Set<string>();
  const openMismatch = supplier.filter((v) => v.result === 'mismatch' && v.accepted === undefined);
  if (openMismatch.length) {
    status = 'CONFLICT';
    for (const v of openMismatch) reasons.add(`mismatch:${v.field}@${v.source}`);
  } else if (!supplierLookups.length) {
    status = 'UNCONFIRMED';
    reasons.add(webLookups.length ? 'web-only' : 'no-source');
  } else {
    const matched = new Set(supplier.filter((v) => v.result === 'match').map((v) => v.field));
    const missing = required.filter((f) => !matched.has(f));
    if (!missing.length) status = 'VERIFIED';
    else {
      status = 'UNCONFIRMED';
      for (const f of missing) {
        const why = supplier.filter((v) => v.field === f && v.result !== 'match');
        if (!why.length) reasons.add('not-stated');
        for (const v of why) reasons.add(v.accepted !== undefined ? 'accepted-mismatch' : v.reason ?? 'not-stated');
      }
      for (const l of supplierLookups) if (l.reason) reasons.add(l.reason);
    }
  }

  let webResult: WebResult | undefined;
  if (webLookups.length) {
    if (web.some((v) => v.result === 'mismatch' && v.accepted === undefined)) webResult = 'WEB-MISMATCH';
    else {
      const matched = new Set(web.filter((v) => v.result === 'match').map((v) => v.field));
      webResult = needs.webRequired.every((f) => matched.has(f)) ? 'WEB-MATCH' : 'WEB-PARTIAL';
    }
  }
  return { status, reasons: [...reasons].sort(), ...(webResult ? { web: webResult } : {}), verdicts };
}

/**
 * A component's status counts its alternates: an alternate's CONFLICT is a
 * CONFLICT of the part (D7). `own` is the component record's outcome.
 */
export function withAlternates(own: Outcome, alternates: readonly Outcome[]): Outcome {
  if (own.status === 'CONFLICT' || !alternates.some((a) => a.status === 'CONFLICT')) return own;
  return { ...own, status: 'CONFLICT', reasons: [...new Set([...own.reasons, 'alternate-conflict'])].sort() };
}

/** Where two records differ in what is computed: the recorded value and the recomputed one (D11). */
export function storedDiffers(rec: VerificationRecord, computed: Outcome): string[] {
  const out: string[] = [];
  if (rec.status !== computed.status) out.push(`status: recorded ${rec.status}, computed ${computed.status}`);
  if (canonicalJson(rec.reasons ?? []) !== canonicalJson(computed.reasons)) out.push(`reasons: recorded ${JSON.stringify(rec.reasons ?? [])}, computed ${JSON.stringify(computed.reasons)}`);
  if ((rec.web ?? null) !== (computed.web ?? null)) out.push(`web: recorded ${rec.web ?? 'none'}, computed ${computed.web ?? 'none'}`);
  return out;
}

/** The record of one target in a file, if any. */
export const findRecord = (file: VerificationFile, t: { component: string; alternate?: string }): VerificationRecord | undefined =>
  file.records.find((r) => targetKey(r) === targetKey(t));
