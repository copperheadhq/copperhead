/**
 * What one stored page proves (add-part-verification D21 steps 4 to 9), from
 * its bytes alone: the half of the checker that online runs and `--offline`
 * replays share, so both give the same proofs from the same bytes (D24).
 *
 * Offline: imports no network code. The fetch, robots and URL policy stay in
 * checker.ts, which the offline paths must not reach.
 */
import { extractText } from './extract.js';
import { proveIdentity, type Proof, type WebPage, type WebTarget } from './prove.js';
import { ownedLines, proveField } from './rows.js';

export interface CheckedField extends Proof {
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

/** Every field asked of one URL, unknown for one reason. */
export const pageFailure = (fields: readonly string[], url: string, reason: string, detail: string): CheckedField[] =>
  fields.map((field) => ({ url, field, result: 'unknown' as const, reason, detail }));

/**
 * The proofs one stored page gives for `fields`, and the page-level reason
 * when it proved nothing (a non-2xx status, unreadable content). Identity is
 * proven once per readable page, whether or not it is among the fields.
 */
export function provePage(target: WebTarget, fields: readonly string[], page: StoredPage): { proofs: CheckedField[]; reason?: string; detail?: string } {
  if (page.status < 200 || page.status >= 300) {
    const detail = `the page answered HTTP ${page.status}`;
    return { proofs: pageFailure(fields, page.url, `http-${page.status}`, detail), reason: `http-${page.status}`, detail };
  }
  const extracted = extractText(page.body, page.contentType);
  if (!extracted.ok) return { proofs: pageFailure(fields, page.url, extracted.reason, extracted.detail), reason: extracted.reason, detail: extracted.detail };
  const web: WebPage = { url: page.url, text: extracted.text, extractor: extracted.extractor, evidence: page.evidence };
  const identity = proveIdentity(target, web);
  const lines = ownedLines(web.text, target);
  const specs = fields.filter((f) => f !== 'mpn' && f !== 'manufacturer');
  return { proofs: [identity.mpn, identity.manufacturer, ...specs.map((f) => proveField(target, f, web, lines))].map((p) => ({ url: page.url, ...p })) };
}
