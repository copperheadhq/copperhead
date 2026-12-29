/**
 * What the committed verification record means for the gates
 * (add-part-verification D11, D15, D17, D22, D26): one reading shared by
 * `check`, `export bom` and `parts accept`, so they can never disagree about
 * a part.
 *
 * - A record is current when its `inputDigest` equals the one the manifest
 *   gives now; otherwise it is stale and the part counts as unverified.
 * - Committed web facts are judged again from their `raw` (no page, no store):
 *   a verdict that differs is an error under the same policy digest (a hand
 *   edit) and a warning under another (an older policy), and the recomputed
 *   result is the one that counts.
 * - Status, reasons and web result are computed from the verdicts and the
 *   acceptances, alternates included; a stored value that differs is an
 *   error, whatever the policy (D11, "Status is recomputed").
 *
 * Offline: imports no network code, so `check` and `export` may use it.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { PartsManifest } from '../kicad/parts/manifest.js';
import { LIFECYCLE_MAX_AGE_DAYS, currentPolicy, type Policy } from './policy.js';
import {
  computeOutcome,
  readRecordFile,
  recordFileSha256,
  recordPath,
  storedDiffers,
  withAlternates,
  type Outcome,
  type Result,
  type Status,
  type Verdict,
  type VerificationFile,
  type VerificationRecord,
  type WebResult,
} from './record.js';
import { targetKey, targetsOf, type VerifyTarget } from './target.js';
import { judgeWebFact } from './web/prove.js';

const DAY_MS = 86_400_000;

/** One mismatch, as a person reads it: where the part is, which field, which source said what. */
export interface GateFinding {
  component: string;
  alternate?: string;
  refs: string[];
  field: string;
  source: string;
  url?: string;
  quote?: string;
  /** The value the source stated, as it wrote it; absent for a verdict-only source. */
  raw?: string;
}

export interface AcceptedFinding extends GateFinding {
  /** Index into the file's `acceptances`. */
  acceptance: number;
  reason: string;
}

/** A web verdict that cites a page, for a person to review. */
export interface WebProofLine {
  alternate?: string;
  field: string;
  result: Result;
  url: string;
  quote?: string;
}

/** A component's verification, its alternates folded in. */
export interface PartGate {
  component: string;
  refs: string[];
  /** `stale`: the part data changed since it was verified; it counts as unverified and gates nothing. */
  state: 'current' | 'stale';
  /** Computed (never the stored value) for a current record; the stored one for a stale record. */
  status: Status;
  reasons: string[];
  web?: WebResult;
  asOf: string;
  /** Whole days from `asOf` to now. */
  ageDays: number;
  /** Unaccepted supplier mismatches: each makes the part CONFLICT. */
  conflicts: GateFinding[];
  /** Unaccepted web mismatches: each blocks the export, never `check` (D22). */
  webMismatches: GateFinding[];
  accepted: AcceptedFinding[];
  webProofs: WebProofLine[];
}

export interface VerificationGates {
  /** The record file, relative to the repo. */
  recordPath: string;
  /** `verificationSha256`: the hash of the file's RFC 8785 form (D10). */
  sha256: string;
  /** One per component with a record, in component order. */
  parts: PartGate[];
  /** Fail `check`: a current CONFLICT, a hand-edited verdict or status, a record that is not well formed. */
  errors: string[];
  /** Never fail: stale, older policy, web mismatches, old records, lapsed acceptances, orphaned records. */
  warnings: string[];
  /** Informational: accepted mismatches, verdicts that cannot be recomputed without the local store. */
  notes: string[];
  /** Indexes of acceptances that cover no current mismatch (reported and kept, D17). */
  lapsed: number[];
}

/** At most three refs, then a count: a component on forty capacitors stays one readable line. */
export function refsLabel(refs: readonly string[], component: string): string {
  if (!refs.length) return component;
  const shown = refs.length > 3 ? `${refs.slice(0, 3).join(', ')} +${refs.length - 3} more` : refs.join(', ');
  return `${shown} (${component})`;
}

const at = (f: Pick<GateFinding, 'source' | 'url'>): string => (f.source === 'web' && f.url ? `the web (${f.url})` : f.source);
const named = (alt: string | undefined): string => (alt === undefined ? '' : ` (alternate ${alt})`);

interface Recomputed {
  rec: VerificationRecord;
  /** Verdicts whose recorded result differs from the recomputed one. */
  differs: string[];
  /** A verdict that is not well formed: an error whatever the policy. */
  shape: string[];
  notRecomputable: string[];
}

/** The record with every committed web verdict judged again from its fact's `raw`, and what disagreed. */
function recompute(rec: VerificationRecord, t: VerifyTarget): Recomputed {
  const differs: string[] = [];
  const shape: string[] = [];
  const notRecomputable = new Set<string>();
  const verdicts: Verdict[] = rec.verdicts.map((v) => {
    const where = `${v.field} at ${at(v)}${named(rec.alternate)}`;
    const facts = v.facts.map((i) => rec.facts[i]!);
    if (facts.some((f) => f.source !== v.source || f.field !== v.field)) shape.push(`the ${where} verdict cites a fact of another field or source`);
    const hasLookup = v.source === 'web' ? rec.lookups.some((l) => l.source === 'web' && l.query.url === v.url) : rec.lookups.some((l) => l.source === v.source);
    if (!hasLookup) shape.push(`the ${where} verdict cites no ${v.source} lookup in the record`);
    if (v.source !== 'web') {
      notRecomputable.add(v.source);
      return v;
    }
    if (v.result !== 'unknown' && !facts.length) {
      shape.push(`the ${where} verdict says ${v.result} but cites no fact`);
      return { ...v, result: 'unknown' };
    }
    const fact = facts[0];
    if (!fact) return v;
    if (fact.raw === undefined) {
      notRecomputable.add('web');
      return v;
    }
    const result = judgeWebFact(t, { field: v.field, raw: fact.raw });
    if (result === v.result) return v;
    differs.push(`${where}: recorded ${v.result}, computed ${result} from "${fact.raw}"`);
    return { ...v, result };
  });
  return { rec: { ...rec, verdicts }, differs, shape, notRecomputable: [...notRecomputable].sort() };
}

function findingsOf(rec: VerificationRecord, outcome: Outcome, refs: string[], file: VerificationFile) {
  const conflicts: GateFinding[] = [];
  const webMismatches: GateFinding[] = [];
  const accepted: AcceptedFinding[] = [];
  const webProofs: WebProofLine[] = [];
  for (const v of outcome.verdicts) {
    const fact = v.facts.length ? rec.facts[v.facts[0]!] : undefined;
    const quote = typeof fact?.locator.quote === 'string' ? fact.locator.quote : undefined;
    if (v.source === 'web' && v.url && fact) webProofs.push({ ...(rec.alternate !== undefined ? { alternate: rec.alternate } : {}), field: v.field, result: v.result, url: v.url, ...(quote ? { quote } : {}) });
    if (v.result !== 'mismatch') continue;
    const f: GateFinding = {
      component: rec.component,
      ...(rec.alternate !== undefined ? { alternate: rec.alternate } : {}),
      refs,
      field: v.field,
      source: v.source,
      ...(v.url ? { url: v.url } : {}),
      ...(quote ? { quote } : {}),
      ...(fact?.raw !== undefined ? { raw: fact.raw } : {}),
    };
    if (v.accepted !== undefined) accepted.push({ ...f, acceptance: v.accepted, reason: file.acceptances[v.accepted]!.reason });
    else (v.source === 'web' ? webMismatches : conflicts).push(f);
  }
  return { conflicts, webMismatches, accepted, webProofs };
}

/** Judge a record file against the targets the manifest gives now. Pure: the clock and the policy are inputs. */
export function gateVerification(file: VerificationFile, targets: readonly VerifyTarget[], opts: { now: number; recordPath: string; policy?: Policy }): VerificationGates {
  const policy = opts.policy ?? currentPolicy();
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const byKey = new Map(targets.map((t) => [targetKey(t), t] as const));
  const refsOf = new Map<string, string[]>();
  for (const t of targets) if (t.alternate === undefined) refsOf.set(t.component, t.refs);

  // each current record, recomputed
  const outcomes = new Map<string, Outcome>();
  const effective = new Map<string, VerificationRecord>();
  for (const r of file.records) {
    const t = byKey.get(targetKey(r));
    const label = `${refsLabel(refsOf.get(r.component) ?? [], r.component)}${named(r.alternate)}`;
    if (!t) {
      warnings.push(`${opts.recordPath} has a record for ${label}, which is not a verifiable part of the manifest any more; it is ignored`);
      continue;
    }
    if (t.inputDigest !== r.inputDigest) continue;
    const re = recompute(r, t);
    for (const s of re.shape) errors.push(`${label}: ${s}`);
    if (re.differs.length) {
      if (r.policy.digest === policy.digest) for (const d of re.differs) errors.push(`${label}: a verdict differs from its committed fact under the same policy (edited by hand?): ${d}`);
      else warnings.push(`${label}: verified under an older policy (${r.policy.digest.slice(0, 12)}); recomputed now: ${re.differs.join('; ')}. \`copperhead parts verify ${t.refs[0] ?? t.component}\` records it under the current one`);
    }
    if (re.notRecomputable.length) notes.push(`${label}: ${re.notRecomputable.join(', ')} verdicts are checked by shape, not recomputed: their values are not committed`);
    effective.set(targetKey(r), re.rec);
    outcomes.set(targetKey(r), computeOutcome(re.rec, t, file.acceptances));
  }

  const parts: PartGate[] = [];
  const used = new Set<number>();
  for (const own of file.records) {
    if (own.alternate !== undefined) continue;
    const t = byKey.get(targetKey(own));
    if (!t) continue;
    const refs = t.refs;
    const label = refsLabel(refs, own.component);
    const first = refs[0] ?? own.component;
    const ageDays = Math.max(0, Math.floor((opts.now - Date.parse(own.asOf)) / DAY_MS));
    const ownOutcome = outcomes.get(targetKey(own));
    if (!ownOutcome) {
      warnings.push(`${label}: its verification is stale: the part data changed after it was verified (${own.asOf}), so it counts as unverified${own.status === 'CONFLICT' ? '; the stale record was a CONFLICT' : ''}. \`copperhead parts verify ${first}\` checks it again`);
      parts.push({ component: own.component, refs, state: 'stale', status: own.status, reasons: own.reasons, ...(own.web ? { web: own.web } : {}), asOf: own.asOf, ageDays, conflicts: [], webMismatches: [], accepted: [], webProofs: [] });
      continue;
    }
    const alts = file.records.filter((a) => a.component === own.component && a.alternate !== undefined);
    const altOutcomes = alts.map((a) => [a, outcomes.get(targetKey(a))] as const).filter((x): x is readonly [VerificationRecord, Outcome] => !!x[1]);
    const final = withAlternates(ownOutcome, altOutcomes.map(([, o]) => o));
    for (const d of storedDiffers(own, final)) errors.push(`${label}: the stored ${d} (the file was edited by hand, or written by an older copperhead)`);
    for (const [a, o] of altOutcomes) for (const d of storedDiffers(a, o)) errors.push(`${label}${named(a.alternate)}: the stored ${d}`);

    const gate: PartGate = { component: own.component, refs, state: 'current', status: final.status, reasons: final.reasons, ...(final.web ? { web: final.web } : {}), asOf: own.asOf, ageDays, conflicts: [], webMismatches: [], accepted: [], webProofs: [] };
    for (const [rec, o] of [[effective.get(targetKey(own))!, ownOutcome] as const, ...altOutcomes.map(([a, ao]) => [effective.get(targetKey(a))!, ao] as const)]) {
      const f = findingsOf(rec, o, refs, file);
      gate.conflicts.push(...f.conflicts);
      gate.webMismatches.push(...f.webMismatches);
      gate.accepted.push(...f.accepted);
      gate.webProofs.push(...f.webProofs);
    }
    for (const a of gate.accepted) used.add(a.acceptance);
    // a web mismatch on an alternate's record also stops the order of the component
    if (gate.webMismatches.length && gate.web !== 'WEB-MISMATCH') gate.web = 'WEB-MISMATCH';

    for (const c of gate.conflicts) errors.push(`${label}${named(c.alternate)} is CONFLICT: ${c.source} says ${c.field} is ${c.raw ?? 'something else'}, against the manifest`);
    for (const w of gate.webMismatches) {
      warnings.push(`${label}${named(w.alternate)}: the web says ${w.field} is ${w.raw ?? 'something else'}: "${w.quote ?? ''}" (${w.url}). It blocks \`export bom\` until the manifest is fixed or \`copperhead parts accept ${first} ${w.field} --source web --url ${w.url} --reason <why>\``);
    }
    for (const a of gate.accepted) notes.push(`${label}${named(a.alternate)}: accepted ${a.field} mismatch at ${at(a)}: ${a.reason}`);
    if (ageDays > LIFECYCLE_MAX_AGE_DAYS) warnings.push(`${label}: its verification is ${ageDays} days old (as of ${own.asOf.slice(0, 10)}); \`copperhead parts verify ${first}\` refreshes it`);
    parts.push(gate);
  }

  const lapsed = file.acceptances.map((_, i) => i).filter((i) => !used.has(i));
  for (const i of lapsed) {
    const a = file.acceptances[i]!;
    warnings.push(`${opts.recordPath}: acceptances[${i}] (${a.component}${named(a.alternate)} ${a.field} at ${at(a)}) covers no current mismatch: it lapsed and is kept; the mismatch counts again if it returns, and the entry can be removed by hand`);
  }
  return { recordPath: opts.recordPath, sha256: recordFileSha256(file), parts, errors, warnings, notes, lapsed };
}

/** The gates of a repo's record file, or null when it has none. Throws RecordFileError for a file that is not a record file. */
export async function readVerificationGates(repoRoot: string, docs: string, manifest: PartsManifest, now: number): Promise<VerificationGates | null> {
  const file = recordPath(repoRoot, docs);
  if (!existsSync(file)) return null;
  const data = await readRecordFile(file);
  return gateVerification(data, targetsOf(manifest).targets, { now, recordPath: path.relative(repoRoot, file) });
}

/**
 * The file with the stored status, reasons and web result of `components`
 * computed again (alternates folded into their component, D7), for a writer
 * that changed their records or the acceptances. A stale or orphaned record
 * keeps what it says.
 */
export function storeOutcomes(file: VerificationFile, targets: readonly VerifyTarget[], components: ReadonlySet<string>): { file: VerificationFile; outcomes: Map<string, Outcome> } {
  const byKey = new Map(targets.map((t) => [targetKey(t), t] as const));
  const outcomes = new Map<string, Outcome>();
  for (const r of file.records) {
    if (!components.has(r.component)) continue;
    const t = byKey.get(targetKey(r));
    if (!t || t.inputDigest !== r.inputDigest) continue;
    outcomes.set(targetKey(r), computeOutcome(r, t, file.acceptances));
  }
  const records = file.records.map((r) => {
    const own = outcomes.get(targetKey(r));
    if (!own) return r;
    const final =
      r.alternate === undefined
        ? withAlternates(own, file.records.filter((a) => a.component === r.component && a.alternate !== undefined).map((a) => outcomes.get(targetKey(a))).filter((o): o is Outcome => !!o))
        : own;
    return { ...r, status: final.status, reasons: final.reasons, web: final.web };
  });
  return { file: { records, acceptances: file.acceptances }, outcomes };
}
