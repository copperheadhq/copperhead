/**
 * Types of the routing engine (add-autoroute-stage, design D0).
 *
 * Two boundaries meet here. `RouteResult`, `RouteOptions`, `RouterIdentity`,
 * `RouterAvailability` and `RouteOutcome` are the public contract, re-exported
 * from index.ts. `RouterAdapter` is the inner seam: a router only ever sees a
 * Specctra DSN and writes a session (SES); everything KiCad-specific stays on
 * the engine's side of it.
 */
import type { CheckReport } from '../kicad/report.js';

/** The router settings from `.copperhead/config.json` (`router.*`). Every field is optional. */
export interface RouterConfig {
  /** Which adapter routes: `freerouting` (the only one today). */
  engine?: string;
  /** Path to the Freerouting jar (also `COPPERHEAD_FREEROUTING_JAR`). */
  freeroutingJar?: string;
  threads?: number;
  maxPasses?: number;
  timeoutSec?: number;
  /** Stitch ground pours across layers with a grid of vias (default true). */
  groundVias?: boolean;
  /** The ground-via grid's pitch in mm (default: from the board's area, 2 to 5 mm). */
  groundViaPitchMm?: number;
  /** Route power nets in the Default class wider than its width (default true). */
  powerWidths?: boolean;
}

/** Defaults pinned by design D9: one thread so repeated runs are comparable. */
export const ROUTER_DEFAULTS = { engine: 'freerouting', threads: 1, maxPasses: 20, timeoutSec: 1800 } as const;

/** What a discovery or an adapter is given to look around with. Tests pass stubs. */
export interface RouterEnv {
  env: NodeJS.ProcessEnv;
  config: RouterConfig;
  /** Runs a program; resolves with its exit code and output, never throws for a non-zero exit. */
  run: ProcessRunner;
  /** Whether a path exists. */
  exists: (p: string) => boolean;
  /** Directory listing, empty when the directory does not exist. */
  list: (dir: string) => string[];
}

export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when the program could not be started at all (ENOENT). */
  notFound?: boolean;
  /** True when the run was stopped for exceeding its timeout. */
  timedOut?: boolean;
}

export type ProcessRunner = (
  file: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<ProcessResult>;

/** One piece the router needs that is not here, with how to get it. Hints hold no absolute path. */
export interface MissingPiece {
  what: 'pcbnew' | 'java' | 'freerouting';
  why: string;
  hint: string;
}

export type AdapterAvailability = { ok: true; version: string } | { ok: false; missing: MissingPiece[] };

export interface AdapterRunOptions {
  threads: number;
  maxPasses: number;
  timeoutSec: number;
  /** Working directory for the router's own scratch output. */
  cwd: string;
}

export interface AdapterRun {
  version: string;
  exitCode: number;
  /** The last lines the router printed, for a failure message. */
  outputTail: string;
  timedOut?: boolean;
}

/** A router behind the DSN/SES seam. Freerouting is the first; another is one new file in adapters/. */
export interface RouterAdapter {
  readonly name: string;
  discover(env: RouterEnv): Promise<AdapterAvailability>;
  route(dsnPath: string, sesPath: string, opts: AdapterRunOptions, env: RouterEnv): Promise<AdapterRun>;
}

/** KiCad's interpreter that can export and import Specctra files. */
export interface KicadPython {
  /** The interpreter binary. Not shown to users (it is an absolute path). */
  path: string;
  /** `pcbnew.Version()`, which must match kicad-cli. */
  version: string;
}

export type RouterAvailability =
  | { ok: true; engine: string; version: string; python: KicadPython }
  | { ok: false; engine: string; missing: MissingPiece[] };

/** routed: zero unrouted; partial: some left; failed: an error; unavailable: no router here. */
export type RouteOutcome = 'routed' | 'partial' | 'failed' | 'unavailable';

/** Who routed, with what settings, on which files (design D9). Recorded in run metadata. */
export interface RouterIdentity {
  engine: string;
  version: string;
  threads: number;
  maxPasses: number;
  /** sha256 of the exported DSN, its first line (which carries the scratch path) normalised. */
  dsnSha256: string;
  sesSha256: string;
}

export interface RouteOptions {
  config?: RouterConfig;
  /** Discovery result to reuse; discovered afresh when omitted. */
  availability?: RouterAvailability;
  /** Overrides for tests: a fake adapter and process environment. */
  adapter?: RouterAdapter;
  env?: Partial<RouterEnv>;
}

export interface CopperAdded {
  segments: number;
  arcs: number;
  vias: number;
}

export interface RouteResult {
  /** The board text with the new copper spliced in and pour fills refreshed. Never written by the engine. */
  text: string;
  /** KiCad's DRC of the spliced text beside the project's rule files. */
  report: CheckReport;
  unroutedBefore: number;
  unroutedAfter: number;
  outcome: Exclude<RouteOutcome, 'unavailable' | 'failed'>;
  added: CopperAdded;
  identity: RouterIdentity;
  /** False when pour fills could not be refreshed (no refill support): the DRC read stored fills. */
  fillsRefreshed: boolean;
  /** Why the pours were not refilled (KiCad 8, teardrop zones), when they were not: the route was judged against their stored fills. */
  fillsNotRefreshed?: string;
  /**
   * DRC findings the route added, by type (`clearance (3 vs 1)`), against the
   * same board's DRC just before routing. Empty when routing made nothing
   * worse, even on a board that already had findings of its own.
   */
  introduced: string[];
  /** Vias added to join pour islands that starved a thermal pad to the main pour (counted in `added.vias` too). */
  stitched?: number;
  /** Routed tracks and vias dropped because they connected nothing. */
  tidied?: number;
  /** Thermal pads a second routing pass gave their spokes back. */
  rerouted?: number;
  /** Ground vias added on a grid, and vias joining pieces of pour that touched nothing (design D2). */
  groundVias?: number;
  islandVias?: number;
  /** Pieces of pour still touching nothing of their net. */
  islandsLeft?: number;
  /** Power nets routed wider than their class's width, net to width in mm (design D8). */
  widened?: Record<string, number>;
  /** Power nets left at their class's width because a pad on them is narrower than any wider width. */
  powerAtMinimum?: string[];
  /** Power nets widening would have widened, when the route with them added a DRC finding and the route without them was kept. */
  widthsDropped?: string[];
  /** Optional repairs after the route (tidy, stitch, second pass, ground vias) that failed and were dropped, each with why; the route before them was kept. */
  repairsSkipped?: string[];
}
