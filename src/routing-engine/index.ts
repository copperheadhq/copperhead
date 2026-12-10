/**
 * The routing engine's public API (add-autoroute-stage, design D0).
 *
 * Code outside src/routing-engine/ imports only from this file
 * (test/routing-engine-boundary.test.ts enforces it). The engine routes a
 * placed KiCad board by delegating to an external autorouter on a scratch
 * copy, and returns board text with only the new copper spliced in. It is
 * LLM-free and network-free, and never writes the design file itself.
 * Tests may import the modules behind it directly.
 */
export { routeBoard } from './route.js';
export { dropCopperAddedSince } from './splice.js';
export { discoverRouter, resetRouterDiscovery } from './discovery.js';
export { RouteError, RouterUnavailableError, describeMissing } from './errors.js';
export { netClassGaps, formatNetClassGaps, layoutBudgets } from './netclass.js';
export { describeFills, describePowerWidths, newFindings, worthWriting } from './route.js';
export type { LayoutBudgets, NetClassGap } from './netclass.js';
export type {
  CopperAdded,
  MissingPiece,
  RouteOptions,
  RouteOutcome,
  RouteResult,
  RouterAdapter,
  RouterAvailability,
  RouterConfig,
  RouterIdentity,
} from './types.js';
export { ROUTER_DEFAULTS } from './types.js';
