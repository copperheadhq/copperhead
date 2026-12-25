/**
 * The finder (add-part-verification D20): an isolated session that proposes,
 * for each wanted field of one part, a URL and the exact sentence on it that
 * states the field. It never reports a value, a verdict or a status.
 *
 * This module holds what every finder shares: the input it is given (the
 * part's identity and the fields wanted, never a spec value from the
 * manifest), the schema its output must meet, and the one correction turn.
 * The provider sessions (anthropic, openai, claude-code, codex) implement
 * `Finder` in a later step; tests and embedders pass their own.
 *
 * The finder talks to an LLM with web search, so the offline paths must not
 * reach this module (the reachability test bans it).
 */
import { fieldOf } from '../../kicad/parts/categories.js';
import type { SupplierPart } from '../../kicad/parts/manifest.js';
import type { VerifyTarget } from '../target.js';
import { wantedFields } from '../target.js';
import { MANUFACTURER_LABELS, PACKAGE_LABELS, labelsFor } from './labels.js';
import { MAX_QUOTE_LENGTH, type WebCandidate } from './prove.js';

/** At most this many candidates for one field (D20). */
export const MAX_CANDIDATES_PER_FIELD = 3;
/** At most this many distinct URLs for one part, proposed in one run and kept in its record (D20, D24). */
export const MAX_URLS_PER_PART = 8;
/** The longest URL the finder may propose; the checker's URL policy has the same cap. */
export const MAX_FINDER_URL_LENGTH = 2048;

/** One field the finder is asked to locate, with how pages name it. */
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
  limits: { candidatesPerField: number; urlsPerPart: number; quoteLength: number };
}

/** A finder session. `correction`, when given, is why its previous answer was refused. */
export interface Finder {
  readonly id: { provider: string; model: string };
  find(input: FinderInput, correction?: string): Promise<unknown>;
}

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
    limits: { candidatesPerField: MAX_CANDIDATES_PER_FIELD, urlsPerPart: MAX_URLS_PER_PART, quoteLength: MAX_QUOTE_LENGTH },
  };
}

export type FinderOutput = { ok: true; candidates: WebCandidate[] } | { ok: false; error: string };

/** Check a finder's answer against the schema (D20). Unknown keys, fields, or limits broken: refused with why. */
export function validateFinderOutput(raw: unknown, input: FinderInput): FinderOutput {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(raw)) return { ok: false, error: 'the answer must be a JSON object {"candidates": [...]}' };
  const extra = Object.keys(raw).filter((k) => k !== 'candidates');
  if (extra.length) return { ok: false, error: `unknown key(s) ${extra.map((k) => JSON.stringify(k)).join(', ')}; the answer has only "candidates"` };
  if (!Array.isArray(raw.candidates)) return { ok: false, error: '"candidates" must be an array' };
  const wanted = new Set(input.fields.map((f) => f.name));
  const out: WebCandidate[] = [];
  const perField = new Map<string, number>();
  const urls = new Set<string>();
  for (const [i, c] of raw.candidates.entries()) {
    const at = `candidates[${i}]`;
    if (!isObj(c)) return { ok: false, error: `${at} must be an object {field, url, quote}` };
    const unknownKeys = Object.keys(c).filter((k) => !['field', 'url', 'quote'].includes(k));
    if (unknownKeys.length) return { ok: false, error: `${at} has unknown key(s) ${unknownKeys.map((k) => JSON.stringify(k)).join(', ')}; a candidate is only {field, url, quote}` };
    const { field, url, quote } = c;
    if (typeof field !== 'string' || typeof url !== 'string' || typeof quote !== 'string') return { ok: false, error: `${at}: field, url and quote must all be strings` };
    if (!wanted.has(field)) return { ok: false, error: `${at}: field "${field}" was not asked for; asked: ${[...wanted].join(', ')}` };
    if (!url || url.length > MAX_FINDER_URL_LENGTH) return { ok: false, error: `${at}: url must be 1 to ${MAX_FINDER_URL_LENGTH} characters` };
    if (!quote.trim() || quote.length > MAX_QUOTE_LENGTH) return { ok: false, error: `${at}: quote must be 1 to ${MAX_QUOTE_LENGTH} characters` };
    const n = (perField.get(field) ?? 0) + 1;
    if (n > MAX_CANDIDATES_PER_FIELD) return { ok: false, error: `more than ${MAX_CANDIDATES_PER_FIELD} candidates for "${field}"` };
    perField.set(field, n);
    urls.add(url);
    if (urls.size > MAX_URLS_PER_PART) return { ok: false, error: `more than ${MAX_URLS_PER_PART} distinct URLs for one part` };
    out.push({ field, url, quote });
  }
  return { ok: true, candidates: out };
}

export type FinderRun =
  | { ok: true; candidates: WebCandidate[]; finder: Finder['id'] }
  | { ok: false; error: string; finder: Finder['id'] };

/**
 * Ask the finder once, and once more with the reason when its answer fails
 * the schema; a second failure is `finder-invalid` (D20). A finder that
 * throws counts as an answer that failed.
 */
export async function runFinder(finder: Finder, input: FinderInput): Promise<FinderRun> {
  let correction: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: unknown;
    try {
      raw = await finder.find(input, correction);
    } catch (err) {
      correction = `the session failed: ${(err as Error).message}`;
      continue;
    }
    const v = validateFinderOutput(raw, input);
    if (v.ok) return { ok: true, candidates: v.candidates, finder: finder.id };
    correction = v.error;
  }
  return { ok: false, error: correction ?? 'no answer', finder: finder.id };
}
