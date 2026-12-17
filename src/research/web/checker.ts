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
import { SecretRefusedError } from '../../util/redact.js';
import { extractText } from './extract.js';
import { proveCandidate, proveIdentity, type Proof, type WebCandidate, type WebPage, type WebTarget } from './prove.js';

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
  /** RFC 3339 UTC. */
  retrievedAt?: string;
  /** Why the page proved nothing at all, when it did not. */
  reason?: string;
  detail?: string;
}

export interface CheckedCandidate extends Proof {
  url: string;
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

const pageFailure = (cands: WebCandidate[], url: string, reason: string, detail: string): CheckedCandidate[] =>
  cands.map((c) => ({ url, field: c.field, result: 'unknown' as const, reason, detail }));

/** Fetch, store, extract and prove every candidate for one target. */
export async function checkCandidates(target: WebTarget, candidates: readonly WebCandidate[], deps: CheckDeps): Promise<WebCheckResult> {
  const byUrl = new Map<string, WebCandidate[]>();
  for (const c of candidates) byUrl.set(c.url, [...(byUrl.get(c.url) ?? []), c]);

  const lookups: WebLookup[] = [];
  const proofs: CheckedCandidate[] = [];
  const notes: string[] = [];
  if (target.lcsc) {
    notes.push(`${target.component} has the LCSC number ${target.lcsc}: whether it names ${target.mpn} (the #535 check) needs a supplier source (lcsc, jlcpcb or lcsc-web); the web check cannot tell`);
  }

  for (const [url, cands] of byUrl) {
    const fields = [...new Set(cands.map((c) => c.field))];
    const out = await deps.net.get(url);
    if (out.kind === 'refused') {
      lookups.push({ source: 'web', url, fields, status: out.status ?? null, reason: out.reason, detail: out.detail });
      proofs.push(...pageFailure(cands, url, out.reason, out.detail));
      continue;
    }
    let evidence: string;
    const retrievedAt = new Date(out.retrievedAt).toISOString();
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
      lookups.push({ source: 'web', url, fields, status: out.status, finalUrl: out.finalUrl, retrievedAt, reason: 'evidence-refused', detail: err.message });
      proofs.push(...pageFailure(cands, url, 'evidence-refused', err.message));
      continue;
    }
    const base = { source: 'web' as const, url, fields, status: out.status, ...(out.finalUrl !== out.url ? { finalUrl: out.finalUrl } : {}), evidence, retrievedAt };
    if (out.status < 200 || out.status >= 300) {
      lookups.push({ ...base, reason: `http-${out.status}`, detail: `the page answered HTTP ${out.status}` });
      proofs.push(...pageFailure(cands, url, `http-${out.status}`, `the page answered HTTP ${out.status}`));
      continue;
    }
    const extracted = extractText(out.body, out.headers['content-type'] ?? '');
    if (!extracted.ok) {
      lookups.push({ ...base, reason: extracted.reason, detail: extracted.detail });
      proofs.push(...pageFailure(cands, url, extracted.reason, extracted.detail));
      continue;
    }
    lookups.push(base);
    const page: WebPage = { url, text: extracted.text, extractor: extracted.extractor, evidence };
    const identity = proveIdentity(target, page);
    proofs.push({ url, ...identity.mpn }, { url, ...identity.manufacturer });
    for (const c of cands) {
      if (c.field === 'mpn' || c.field === 'manufacturer') continue; // answered by the page's identity above
      proofs.push({ url, ...proveCandidate(target, c, page) });
    }
  }
  return { lookups, proofs, notes };
}
