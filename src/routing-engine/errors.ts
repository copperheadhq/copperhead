import type { MissingPiece } from './types.js';

/** Routing failed: the router errored or timed out, or its copper could not be spliced or read back. */
export class RouteError extends Error {
  override name = 'RouteError';
}

/**
 * No router can run here (design D5): KiCad's pcbnew, a Java runtime, or the
 * router itself is missing. Raised before anything is exported, so nothing was
 * written. Callers treat it differently from RouteError: the layout stage
 * degrades to a labelled ratsnest draft, and `auto_route` says what to install.
 */
export class RouterUnavailableError extends RouteError {
  override name = 'RouterUnavailableError';
  readonly missing: MissingPiece[];
  constructor(missing: MissingPiece[]) {
    super(describeMissing(missing));
    this.missing = missing;
  }
}

/** One line per missing piece: what, why, and how to install it. */
export function describeMissing(missing: MissingPiece[]): string {
  return (
    'router unavailable: ' +
    missing.map((m) => `${m.what}: ${m.why}. ${m.hint}`).join(' ')
  );
}
