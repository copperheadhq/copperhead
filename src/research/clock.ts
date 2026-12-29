/**
 * The one place verification reads the wall clock (add-part-verification D8).
 *
 * A verdict is a pure function of facts, the resolved part, the policy and
 * `asOf`; the clock only decides *when* a run happened, which is recorded and
 * then treated as an input. Everything under src/research/ takes a `now`
 * function and defaults it to `systemNow`, so tests and `--offline` replays
 * pin time instead of reading it. A test (research-clock) fails on any
 * `Date.now()` or argument-less `new Date()` elsewhere under src/research/.
 */

/** Epoch milliseconds from the system clock. */
export const systemNow = (): number => Date.now();

/** RFC 3339 UTC with millisecond precision, the form every record stores. */
export const rfc3339 = (epochMs: number): string => new Date(epochMs).toISOString();

/**
 * Read an `--as-of` value: an RFC 3339 instant, or a bare date read as its
 * UTC midnight. Returns the normalized RFC 3339 string, or null when the text
 * is not a date.
 */
export function parseAsOf(text: string): string | null {
  const t = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(t)) return null;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : t.replace(' ', 'T'));
  return Number.isNaN(ms) ? null : rfc3339(ms);
}
