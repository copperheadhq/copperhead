/**
 * The finder (add-part-verification D20): an isolated session that proposes
 * the pages most likely to state the wanted fields of one part. It never
 * reports a value, a quote, a verdict or a status: the checker reads the pages.
 *
 * This module holds what every finder shares: the input it is given (the
 * part's identity and the fields wanted, never a spec value from the
 * manifest), the schema its output must meet, and the one correction turn.
 * The provider sessions implement `Finder` under finders/ (claude-code so far;
 * anthropic, openai and codex follow); tests and embedders pass their own.
 *
 * The finder talks to an LLM with web search, so the offline paths must not
 * reach this module (the reachability test bans it).
 */
import { fieldOf } from '../../kicad/parts/categories.js';
import type { SupplierPart } from '../../kicad/parts/manifest.js';
import type { VerifyTarget } from '../target.js';
import { wantedFields } from '../target.js';
import { MANUFACTURER_LABELS, PACKAGE_LABELS, labelsFor } from './labels.js';

/** At most this many distinct URLs for one part, proposed in one run and kept in its record (D20, D24). */
export const MAX_URLS_PER_PART = 8;
/** The longest URL the finder may propose; the checker's URL policy has the same cap. */
export const MAX_FINDER_URL_LENGTH = 2048;

/** One field the pages should state, with how pages name it. */
export interface WantedField {
  name: string;
  label: string;
  hints: readonly string[];
}

/** Everything a finder is told about one part. No spec value, rationale or other repo content (D20). */
export interface FinderInput {
  component: string;
  alternate?: string;
  category: string;
  mpn: string;
  manufacturer?: string;
  suppliers: { supplier: string; partNumber: string }[];
  fields: WantedField[];
  limits: { urlsPerPart: number };
}

/** A finder session. `correction`, when given, is why its previous answer was refused. */
export interface Finder {
  readonly id: { provider: string; model: string };
  find(input: FinderInput, correction?: string): Promise<unknown>;
}

/**
 * The finder cannot run at all (no login, a usage limit, a missing SDK), so
 * asking again or going on to the next part would fail the same way. It is not
 * a bad answer: nothing about the part is recorded from it.
 */
export class FinderUnavailableError extends Error {}

const IDENTITY_LABELS: Record<string, { label: string; hints: readonly string[] }> = {
  mpn: { label: 'manufacturer part number', hints: ['part number', 'mfr part number', 'manufacturer part number', 'MPN'] },
  manufacturer: { label: 'manufacturer', hints: MANUFACTURER_LABELS },
  package: { label: 'package or case', hints: PACKAGE_LABELS },
};

/** The finder's input for one target: identity and the wanted fields only. */
export function finderInput(t: VerifyTarget): FinderInput {
  const fields: WantedField[] = wantedFields(t).map((name) => {
    const id = IDENTITY_LABELS[name];
    if (id) return { name, label: id.label, hints: id.hints };
    return { name, label: fieldOf(t.category, name)?.label ?? name, hints: labelsFor(t.category, name) ?? [] };
  });
  const suppliers = (t.suppliers as SupplierPart[]).map((s) => ({ supplier: s.supplier, partNumber: s.partNumber }));
  return {
    component: t.component,
    ...(t.alternate !== undefined ? { alternate: t.alternate } : {}),
    category: t.category,
    mpn: t.mpn,
    ...(t.manufacturer ? { manufacturer: t.manufacturer } : {}),
    suppliers,
    fields,
    limits: { urlsPerPart: MAX_URLS_PER_PART },
  };
}

export type FinderOutput = { ok: true; pages: string[] } | { ok: false; error: string };

/** Check a finder's answer against the schema (D20): `{pages: [url, ...]}` and nothing else. A repeated URL counts once. */
export function validateFinderOutput(raw: unknown, input: FinderInput): FinderOutput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'the answer must be a JSON object {"pages": [...]}' };
  const { pages, ...extra } = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(extra);
  if (unknownKeys.length) return { ok: false, error: `unknown key(s) ${unknownKeys.map((k) => JSON.stringify(k)).join(', ')}; the answer has only "pages"` };
  if (!Array.isArray(pages)) return { ok: false, error: '"pages" must be an array of URLs' };
  for (const [i, url] of pages.entries()) {
    if (typeof url !== 'string') return { ok: false, error: `pages[${i}] must be a URL string` };
    if (!url || url.length > MAX_FINDER_URL_LENGTH) return { ok: false, error: `pages[${i}] must be 1 to ${MAX_FINDER_URL_LENGTH} characters` };
  }
  const urls = [...new Set(pages as string[])];
  if (urls.length > input.limits.urlsPerPart) return { ok: false, error: `more than ${input.limits.urlsPerPart} distinct URLs for one part` };
  return { ok: true, pages: urls };
}

export type FinderRun =
  | { ok: true; pages: string[]; finder: Finder['id'] }
  | { ok: false; error: string; finder: Finder['id'] };

/**
 * Ask the finder once, and once more with the reason when its answer fails
 * the schema; a second failure is `finder-invalid` (D20). A finder that
 * throws counts as an answer that failed, except FinderUnavailableError, which
 * is passed on: it says nothing about this part.
 */
export async function runFinder(finder: Finder, input: FinderInput): Promise<FinderRun> {
  let correction: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: unknown;
    try {
      raw = await finder.find(input, correction);
    } catch (err) {
      if (err instanceof FinderUnavailableError) throw err;
      correction = `the session failed: ${(err as Error).message}`;
      continue;
    }
    const v = validateFinderOutput(raw, input);
    if (v.ok) return { ok: true, pages: v.pages, finder: finder.id };
    correction = v.error;
  }
  return { ok: false, error: correction ?? 'no answer', finder: finder.id };
}
