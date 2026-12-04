/**
 * `copperhead route`: route the configured board through the routing engine
 * (add-autoroute-stage), from the command line. LLM-free and network-free:
 * the only programs it starts are KiCad's Python, kicad-cli and the local
 * router. It writes the board only with `write`, and only when the route made
 * progress and added no DRC finding, the same rule as the `auto_route` tool.
 * copperbench's router track drives it (`--write --json`).
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { loadConstraints } from '../memory/constraints.js';
import { Transcript } from '../agent/transcript.js';
import { recordRouterRun, type RouterRecord } from '../agent/runmeta.js';
import {
  describeMissing,
  discoverRouter,
  formatNetClassGaps,
  netClassGaps,
  routeBoard,
  RouteError,
  type CopperAdded,
  type MissingPiece,
  type RouterIdentity,
} from '../routing-engine/index.js';

export interface RouteCommandResult {
  /** The routed board text, whether or not it was written; saved beside the transcript as the run's artifact. */
  routedText?: string;
  /** True when the board is (or would be) fully routed with no finding added. */
  ok: boolean;
  outcome: 'routed' | 'partial' | 'failed' | 'unavailable' | 'blocked';
  /** Whether the board file was written. */
  written: boolean;
  board: string | null;
  unroutedBefore: number | null;
  unroutedAfter: number | null;
  /** The connections still unrouted, `NET: A to B`. */
  unroutedConnections: string[];
  added: CopperAdded | null;
  /** DRC finding types the route added, against the board before routing. */
  introduced: string[];
  /** Stitching vias added for thermal pads the route starved (counted in `added.vias`). */
  stitched?: number;
  /** Routed tracks and vias dropped because they connected nothing. */
  tidied?: number;
  router: RouterIdentity | null;
  /** What is missing, when no router can run. */
  missing?: MissingPiece[];
  /** Why routing failed or was blocked. */
  error?: string;
  /** The router that was to run, when routing did not get as far as an identity (failed, blocked, unavailable). */
  engine?: { engine: string; version: string | null };
  wallClockMs: number;
}

const empty = (board: string | null, t0: number): Omit<RouteCommandResult, 'outcome' | 'ok'> => ({
  written: false,
  board,
  unroutedBefore: null,
  unroutedAfter: null,
  unroutedConnections: [],
  added: null,
  introduced: [],
  router: null,
  wallClockMs: Date.now() - t0,
});

/**
 * Route and leave the run's audit trail: `.copperhead/runs/<ts>/transcript.jsonl`
 * with `run-start`, `router` and `run-end` events, as every copperhead run does.
 * The transcript, not stdout, is what a scorer may read (copperbench STANDARD §4).
 */
export async function runRoute(repoRoot: string, opts: { write?: boolean } = {}): Promise<RouteCommandResult> {
  const transcript = new Transcript(repoRoot);
  await transcript.init();
  await transcript.event('run-start', { command: 'route', write: Boolean(opts.write) });
  const result = await route(repoRoot, opts);
  // the route as the router made it, kept with the run even when not written
  // (refused for a finding it adds, or partial), so it can be inspected later
  if (result.routedText !== undefined) await writeFile(path.join(transcript.dir, 'routed.kicad_pcb'), result.routedText, 'utf8');
  const r = result.router;
  const record: RouterRecord = {
    source: 'route',
    outcome: result.outcome,
    engine: r?.engine ?? result.engine?.engine ?? 'unknown',
    version: r?.version ?? result.engine?.version ?? null,
    threads: r?.threads ?? null,
    maxPasses: r?.maxPasses ?? null,
    dsnSha256: r?.dsnSha256 ?? null,
    sesSha256: r?.sesSha256 ?? null,
    unroutedBefore: result.unroutedBefore,
    unroutedAfter: result.unroutedAfter,
    ...(result.error ? { detail: result.error } : {}),
  };
  await recordRouterRun(transcript.dir, record);
  await transcript.event('run-end', {
    exitPath: exitPathOf(result),
    outcome: result.outcome,
    written: result.written,
    added: result.added,
    introduced: result.introduced,
    unroutedConnections: result.unroutedConnections,
    wallClockMs: result.wallClockMs,
  });
  return result;
}

/**
 * The run-end exit path (a scorer reads it, never stdout): `done` for a full,
 * clean route; `router-unavailable` when no router can run here;
 * `route-blocked` when a layout constraint's net class keeps the router from
 * running; `router-error` when routing itself failed; `route-incomplete` for a
 * route left partial or adding a DRC finding.
 */
export function exitPathOf(r: RouteCommandResult): string {
  if (r.ok) return 'done';
  if (r.outcome === 'unavailable') return 'router-unavailable';
  if (r.outcome === 'blocked') return 'route-blocked';
  if (r.outcome === 'failed') return 'router-error';
  return 'route-incomplete';
}

async function route(repoRoot: string, opts: { write?: boolean }): Promise<RouteCommandResult> {
  const t0 = Date.now();
  const config = await loadConfig(repoRoot);
  if (!config.board) return { ...empty(null, t0), ok: false, outcome: 'failed', error: 'no board configured in .copperhead/config.json' };
  const boardPath = path.join(repoRoot, config.board);
  if (!existsSync(boardPath)) return { ...empty(config.board, t0), ok: false, outcome: 'failed', error: `${config.board} does not exist` };

  const availability = await discoverRouter(config.router ?? {});
  if (!availability.ok) {
    return {
      ...empty(config.board, t0),
      ok: false,
      outcome: 'unavailable',
      missing: availability.missing,
      error: describeMissing(availability.missing),
      engine: { engine: availability.engine, version: null },
    };
  }
  const engine = { engine: availability.engine, version: availability.version };
  const project = boardPath.replace(/\.kicad_pcb$/i, '.kicad_pro');
  const gaps = existsSync(project) ? netClassGaps(await readFile(project, 'utf8'), await loadConstraints(repoRoot).catch(() => ({}))) : [];
  if (gaps.length) return { ...empty(config.board, t0), ok: false, outcome: 'blocked', error: formatNetClassGaps(gaps), engine };

  const before = await readFile(boardPath, 'utf8');
  let r;
  try {
    r = await routeBoard(boardPath, before, { config: config.router ?? {}, availability });
  } catch (e) {
    if (!(e instanceof RouteError)) throw e;
    return { ...empty(config.board, t0), ok: false, outcome: 'failed', error: e.message, engine };
  }
  const progress = r.unroutedAfter < r.unroutedBefore;
  const clean = r.introduced.length === 0;
  const written = Boolean(opts.write) && progress && clean;
  if (written) await writeFile(boardPath, r.text, 'utf8');
  return {
    ok: r.outcome === 'routed' && clean,
    outcome: r.outcome,
    written,
    board: config.board,
    unroutedBefore: r.unroutedBefore,
    unroutedAfter: r.unroutedAfter,
    unroutedConnections: r.report.unroutedConnections ?? [],
    added: r.added,
    introduced: r.introduced,
    stitched: r.stitched ?? 0,
    tidied: r.tidied ?? 0,
    router: r.identity,
    routedText: r.text,
    wallClockMs: Date.now() - t0,
  };
}

/** The human summary `copperhead route` prints. */
export function formatRoute(r: RouteCommandResult): string {
  if (r.outcome === 'unavailable' || r.outcome === 'blocked' || (r.outcome === 'failed' && !r.router)) {
    return `not routed (${r.outcome}): ${r.error ?? ''}`.trim();
  }
  const lines = [
    `${r.outcome}: unrouted ${r.unroutedBefore} -> ${r.unroutedAfter}; ` +
      `+${(r.added?.segments ?? 0) + (r.added?.arcs ?? 0)} track segment(s), +${r.added?.vias ?? 0} via(s); ` +
      `${r.router?.engine} ${r.router?.version}, ${(r.wallClockMs / 1000).toFixed(1)} s`,
    r.introduced.length ? `the route adds DRC findings: ${r.introduced.join(', ')}` : 'the route adds no DRC finding',
    r.written ? `wrote ${r.board}` : 'board not written' + (r.introduced.length ? ' (the route adds findings)' : r.unroutedAfter === r.unroutedBefore ? ' (no progress)' : ' (pass --write to write it)'),
  ];
  if (r.unroutedConnections.length) lines.push('still unrouted:', ...r.unroutedConnections.map((c) => `  ${c}`));
  return lines.join('\n');
}
