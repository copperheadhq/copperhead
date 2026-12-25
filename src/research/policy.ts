/**
 * The verification policy (add-part-verification D8): everything that decides
 * a verdict besides the facts and the part, as one version and one digest.
 *
 * The digest is the SHA-256 of the RFC 8785 form of the registry rules (with
 * the unit kinds they name), the manufacturer table and the web check's
 * extractor and label tables. A change to any of them changes the digest, so
 * `check` reports a record computed under an older policy instead of calling
 * it hand-edited (D11). Supplier mapping tables join this object when the
 * supplier sources land.
 *
 * Offline: imports no network code, so `check` and `export` may use it.
 */
import { canonicalSha256 } from '../kicad/parts/canonical.js';
import { REGISTRY } from '../kicad/parts/categories.js';
import { manufacturerTable } from '../kicad/parts/manufacturers.js';
import { webPolicy } from './web/labels.js';

/** Bumped by hand when a verdict rule changes in code that the digest cannot see. */
export const POLICY_VERSION = 1;

/** A record older than this at the current date is flagged, never failed (D12, "Old records are flagged"). */
export const LIFECYCLE_MAX_AGE_DAYS = 30;

export interface Policy {
  version: number;
  digest: string;
}

/** Functions in the registry (a `covers` test, a `read` hook) are named, not serialized. */
function plain(v: unknown): unknown {
  if (typeof v === 'function') return `fn:${v.name || 'anonymous'}`;
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = plain(x);
    return out;
  }
  return v;
}

/** The plain-data form of the policy, for the digest and for tests. */
export function policyInputs(): unknown {
  return plain({
    version: POLICY_VERSION,
    lifecycleMaxAgeDays: LIFECYCLE_MAX_AGE_DAYS,
    registry: REGISTRY,
    manufacturers: manufacturerTable(),
    web: webPolicy(),
  });
}

let cached: Policy | null = null;

/** The current policy. Computed once per process: every input is a constant. */
export function currentPolicy(): Policy {
  cached ??= { version: POLICY_VERSION, digest: canonicalSha256(policyInputs()) };
  return cached;
}
