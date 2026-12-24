/**
 * What one stored page proves (add-part-verification D21 steps 4 to 9), from
 * its bytes alone: the half of the checker that online runs and `--offline`
 * replays share, so both give the same proofs from the same bytes (D24).
 *
 * Offline: imports no network code. The fetch, robots and URL policy stay in
 * checker.ts, which the offline paths must not reach.
 */
import { extractText } from './extract.js';
import { proveCandidate, proveIdentity, type Proof, type WebCandidate, type WebPage, type WebTarget } from './prove.js';

export interface CheckedCandidate extends Proof {
  url: string;
}

/** A page the store holds: its final status, content type and bytes. */
export interface StoredPage {
  url: string;
  status: number;
  contentType: string;
  body: Uint8Array;
  /** SHA-256 of `body`. */
  evidence: string;
}

/** Every candidate on one URL, unknown for one reason. */
export const pageFailure = (cands: readonly WebCandidate[], url: string, reason: string, detail: string): CheckedCandidate[] =>
  cands.map((c) => ({ url, field: c.field, result: 'unknown' as const, reason, detail }));

/**
 * The proofs one stored page gives for the candidates pinned to it, and the
 * page-level reason when it proved nothing (a non-2xx status, unreadable
 * content). Identity is proven once per readable page; a candidate naming
 * `mpn` or `manufacturer` is answered by that proof.
 */
export function provePage(target: WebTarget, cands: readonly WebCandidate[], page: StoredPage): { proofs: CheckedCandidate[]; reason?: string; detail?: string } {
  if (page.status < 200 || page.status >= 300) {
    const detail = `the page answered HTTP ${page.status}`;
    return { proofs: pageFailure(cands, page.url, `http-${page.status}`, detail), reason: `http-${page.status}`, detail };
  }
  const extracted = extractText(page.body, page.contentType);
  if (!extracted.ok) return { proofs: pageFailure(cands, page.url, extracted.reason, extracted.detail), reason: extracted.reason, detail: extracted.detail };
  const web: WebPage = { url: page.url, text: extracted.text, extractor: extracted.extractor, evidence: page.evidence };
  const identity = proveIdentity(target, web);
  const proofs: CheckedCandidate[] = [
    { url: page.url, ...identity.mpn },
    { url: page.url, ...identity.manufacturer },
  ];
  for (const c of cands) {
    if (c.field === 'mpn' || c.field === 'manufacturer') continue;
    proofs.push({ url: page.url, ...proveCandidate(target, c, web) });
  }
  return { proofs };
}
