/**
 * The network half of the web check (add-part-verification D21 steps 1 to
 * 4): every proposed URL goes through the `web-evidence` profile (URL policy,
 * robots.txt, fetch), its bytes into the local evidence store, its text
 * through the extractor, and then prove.ts decides what it proves.
 *
 * One fetch per distinct URL, however many fields the finder pinned to it.
 * Nothing here throws for a network, HTTP or content problem: each becomes
 * the reason the candidates on that page are `unknown`.
 *
 * This module reaches the network, so the offline paths must never import it
 * (the reachability test bans it); replay uses prove.ts on stored bytes.
 */
import type { EvidenceStore } from '../evidence.js';
import { redactUrl } from '../evidence.js';
import type { WebEvidenceRun } from '../net.js';
import { rfc3339 } from '../clock.js';
import { SecretRefusedError } from '../../util/redact.js';
import { pageFailure, provePage, type CheckedCandidate, type StoredPage } from './page.js';
import type { WebCandidate, WebTarget } from './prove.js';

export type { CheckedCandidate } from './page.js';

/** One fetched (or refused) page, as the record will list it (D23). */
export interface WebLookup {
  source: 'web';
  url: string;
  /** The fields the finder pinned to this URL. */
  fields: string[];
  /** The final HTTP status, or null when no response was obtained. */
  status: number | null;
  finalUrl?: string;
  /** SHA-256 of the stored bytes. */
  evidence?: string;
  /** The stored response's content type, so a replay extracts it the same way. */
  contentType?: string;
  /** RFC 3339 UTC. */
  retrievedAt?: string;
  /** Why the page proved nothing at all, when it did not. */
  reason?: string;
  detail?: string;
}

export interface WebCheckResult {
  lookups: WebLookup[];
  /** One entry per candidate, plus the identity proofs of every page that was read. */
  proofs: CheckedCandidate[];
  /** Things the web check cannot do for this part, said once. */
  notes: string[];
}

export interface CheckDeps {
  net: WebEvidenceRun;
  store: EvidenceStore;
}

/** One URL fetched and stored: the lookup, and the stored page when there is one to prove. */
export interface FetchedUrl {
  lookup: WebLookup;
  page?: StoredPage;
  /** The refusal reason when nothing was obtained (`network`, `timeout`, `quota`, a URL policy or robots refusal). */
  refused?: string;
}

/** Fetch one URL through the `web-evidence` profile and store its bytes (D21 steps 1 to 3). Never throws for a network or content problem. */
export async function fetchUrl(url: string, fields: readonly string[], deps: CheckDeps): Promise<FetchedUrl> {
  const out = await deps.net.get(url);
  if (out.kind === 'refused') {
    return { lookup: { source: 'web', url, fields: [...fields], status: out.status ?? null, reason: out.reason, detail: out.detail }, refused: out.reason };
  }
  const retrievedAt = rfc3339(out.retrievedAt);
  const contentType = out.headers['content-type'] ?? '';
  let evidence: string;
  try {
    const line = await deps.store.put(out.body, {
      source: 'web',
      endpoint: out.url,
      url: redactUrl(out.url, 'all'),
      finalUrl: redactUrl(out.finalUrl, 'all'),
      status: out.status,
      headers: out.headers,
      ...(out.contentEncoding ? { contentEncoding: out.contentEncoding } : {}),
      retrievedAt,
    });
    evidence = line.sha256;
  } catch (err) {
    if (!(err instanceof SecretRefusedError)) throw err;
    return { lookup: { source: 'web', url, fields: [...fields], status: out.status, finalUrl: out.finalUrl, retrievedAt, reason: 'evidence-refused', detail: err.message } };
  }
  return {
    lookup: { source: 'web', url, fields: [...fields], status: out.status, ...(out.finalUrl !== out.url ? { finalUrl: out.finalUrl } : {}), evidence, contentType, retrievedAt },
    page: { url, status: out.status, contentType, body: out.body, evidence },
  };
}

/** The proofs of one fetched URL: the stored page's, or every candidate unknown for the fetch's reason. */
export function proveFetched(target: WebTarget, cands: readonly WebCandidate[], fetched: FetchedUrl): { lookup: WebLookup; proofs: CheckedCandidate[] } {
  const { lookup } = fetched;
  if (!fetched.page) return { lookup, proofs: pageFailure(cands, lookup.url, lookup.reason ?? 'unreadable', lookup.detail ?? 'the page was not read') };
  const proved = provePage(target, cands, fetched.page);
  return { lookup: proved.reason ? { ...lookup, reason: proved.reason, detail: proved.detail } : lookup, proofs: proved.proofs };
}

/** The #535 note: a part with an LCSC number needs a supplier source for that check. */
export const lcscNote = (target: WebTarget): string | null =>
  target.lcsc ? `${target.component} has the LCSC number ${target.lcsc}: whether it names ${target.mpn} (the #535 check) needs a supplier source (lcsc, jlcpcb or lcsc-web); the web check cannot tell` : null;

/** Fetch, store, extract and prove every candidate for one target. */
export async function checkCandidates(target: WebTarget, candidates: readonly WebCandidate[], deps: CheckDeps): Promise<WebCheckResult> {
  const byUrl = new Map<string, WebCandidate[]>();
  for (const c of candidates) byUrl.set(c.url, [...(byUrl.get(c.url) ?? []), c]);

  const lookups: WebLookup[] = [];
  const proofs: CheckedCandidate[] = [];
  const note = lcscNote(target);
  for (const [url, cands] of byUrl) {
    const fetched = await fetchUrl(url, [...new Set(cands.map((c) => c.field))], deps);
    const proved = proveFetched(target, cands, fetched);
    lookups.push(proved.lookup);
    proofs.push(...proved.proofs);
  }
  return { lookups, proofs, notes: note ? [note] : [] };
}
