/**
 * `copperhead route`: route the configured board through the routing engine
 * (add-autoroute-stage), from the command line. LLM-free and network-free:
 * the only programs it starts are KiCad's Python, kicad-cli and the local
 * router. It writes the board only with `write`, and only when the route made
 * progress and added no DRC finding, the same rule as the `auto_route` tool.
 * With `write` it also runs the configured schematic's ERC and reports it.
 * copperbench's router track drives it (`--write --json`).
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { runErc } from '../kicad/cli.js';
import { Transcript } from '../agent/transcript.js';
import { recordRouterRun, type RouterRecord } from '../agent/runmeta.js';
import {
  describeMissing,
  discoverRouter,
  describeFills,
  describePowerWidths,
  formatNetClassGaps,
  layoutBudgets,
  routeBoard,
  worthWriting,
  RouteError,
  type CopperAdded,
  type MissingPiece,
  type RouterIdentity,
} from '../routing-engine/index.js';

export interface RouteCommandResult {
  /** The routed board text, whether or not it was written; saved beside the transcript as the run's artifact. */
  routedText?: string;
  /** The board as it was before routing, saved beside it, so a written route can be undone from the run alone. */
  beforeText?: string;
  /** Whether the pours were refilled around the route; false names why in `fillsNotRefreshed`. */
  fillsRefreshed?: boolean;
  fillsNotRefreshed?: string;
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
  /** Thermal pads a second routing pass gave their spokes back. */
  rerouted?: number;
  /** Ground vias added on a grid, vias joining pour pieces that touched nothing, and such pieces left. */
  groundVias?: number;
  islandVias?: number;
  islandsLeft?: number;
  /** Power nets routed wider than their class's width, net to width in mm. */
  widened?: Record<string, number>;
  /** Power nets left at their class's width: a pad on them is narrower than any wider width. */
  powerAtMinimum?: string[];
  /** Power nets left at their class's width because the route with them wider added DRC findings. */
  widthsDropped?: string[];
  /** Optional repairs after the route that failed and were dropped, each with why. */
  repairsSkipped?: string[];
  router: RouterIdentity | null;
  /** What is missing, when no router can run. */
  missing?: MissingPiece[];
  /**
   * With --write: the configured schematic's ERC, run beside the route's DRC
   * and reported, never a block (routing changes only the board). Null when
   * no schematic is configured; `error` when ERC could not run.
   */
  erc?: { ok: boolean; findings: number; types: string[]; error?: string } | null;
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
  if (result.beforeText !== undefined) await writeFile(path.join(transcript.dir, 'before.kicad_pcb'), result.beforeText, 'utf8');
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
    ...(result.erc !== undefined ? { erc: result.erc } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.fillsRefreshed === false ? { fillsNotRefreshed: result.fillsNotRefreshed } : {}),
    wallClockMs: result.wallClockMs,
  });
  return result;
}

/** The process exit code: 0 for a full route that adds no DRC finding, 2 when no router can run here, 1 for anything else. */
export function exitCodeOf(r: RouteCommandResult): 0 | 1 | 2 {
  return r.ok ? 0 : r.outcome === 'unavailable' ? 2 : 1;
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
  const budgets = await layoutBudgets(repoRoot, boardPath);
  if ('unreadable' in budgets) return { ...empty(config.board, t0), ok: false, outcome: 'blocked', error: budgets.unreadable, engine };
  if (budgets.gaps.length) return { ...empty(config.board, t0), ok: false, outcome: 'blocked', error: formatNetClassGaps(budgets.gaps), engine };
  // with --write, the design's ERC is run and reported beside the route's DRC
  // (verification-gated out, SPEC §1.3); routing never changes the schematic,
  // so findings the schematic already has do not block the board's write
  const erc = opts.write ? await schematicErc(repoRoot, config.schematic) : undefined;

  const before = await readFile(boardPath, 'utf8');
  let r;
  try {
    r = await routeBoard(boardPath, before, { config: config.router ?? {}, availability });
  } catch (e) {
    if (!(e instanceof RouteError)) throw e;
    return { ...empty(config.board, t0), ok: false, outcome: 'failed', error: e.message, engine, ...(erc !== undefined ? { erc } : {}) };
  }
  const clean = r.introduced.length === 0;
  let written = Boolean(opts.write) && clean && worthWriting(r.unroutedBefore, r.unroutedAfter, before, r.text);
  let error: string | undefined;
  if (written && (await readFile(boardPath, 'utf8')) !== before) {
    // saved while the router ran (in KiCad, say): writing would discard that edit
    written = false;
    error = `${config.board} changed on disk while it was being routed, so the route was not written; route it again`;
  }
  if (written) await writeFile(boardPath, r.text, 'utf8');
  return {
    ...(error ? { error } : {}),
    ...(erc !== undefined ? { erc } : {}),
    // a write that was asked for and refused (the board changed meanwhile) is not a success
    ok: r.outcome === 'routed' && clean && !error,
    beforeText: before,
    fillsRefreshed: r.fillsRefreshed,
    ...(r.fillsRefreshed ? {} : { fillsNotRefreshed: r.fillsNotRefreshed }),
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
    rerouted: r.rerouted ?? 0,
    groundVias: r.groundVias ?? 0,
    islandVias: r.islandVias ?? 0,
    islandsLeft: r.islandsLeft ?? 0,
    widened: r.widened ?? {},
    powerAtMinimum: r.powerAtMinimum ?? [],
    widthsDropped: r.widthsDropped ?? [],
    ...(r.repairsSkipped?.length ? { repairsSkipped: r.repairsSkipped } : {}),
    router: r.identity,
    routedText: r.text,
    wallClockMs: Date.now() - t0,
  };
}

/** The configured schematic's ERC, summarised for the route's report; null without a schematic. */
async function schematicErc(repoRoot: string, schematic: string | null): Promise<NonNullable<RouteCommandResult['erc']> | null> {
  if (!schematic) return null;
  try {
    const r = await runErc(path.join(repoRoot, schematic));
    return { ok: r.ok, findings: r.violations.length, types: [...new Set(r.violations.map((v) => v.type))].sort() };
  } catch (e) {
    return { ok: false, findings: 0, types: [], error: (e as Error).message };
  }
}

/** Why a route was not written, for the human summary; empty when only --write was missing. */
function notWrittenReason(r: RouteCommandResult): string {
  if (r.introduced.length) return ' (the route adds findings)';
  const before = r.unroutedBefore ?? 0;
  const after = r.unroutedAfter ?? 0;
  if (after > before) return ` (the route leaves more connections unrouted than before: ${before} -> ${after})`;
  if (r.routedText !== undefined && r.beforeText !== undefined && !worthWriting(before, after, r.beforeText, r.routedText)) {
    return after === 0 ? ' (nothing to route: the board is already routed)' : ' (no progress)';
  }
  return ' (pass --write to write it)';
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
    r.written
      ? `wrote ${r.board}`
      : r.error
        ? `board not written: ${r.error}`
        : 'board not written' + notWrittenReason(r),
  ];
  const fills = describeFills({ fillsRefreshed: r.fillsRefreshed !== false, fillsNotRefreshed: r.fillsNotRefreshed });
  if (fills) lines.push(`warning: ${fills}`);
  if (r.rerouted) lines.push(`routed around ${r.rerouted} thermal pad(s) the first pass left starved`);
  if (r.groundVias || r.islandVias) {
    lines.push(`ground pours stitched with ${r.groundVias ?? 0} via(s)${r.islandVias ? `; ${r.islandVias} via(s) join pieces of pour that touched nothing` : ''}`);
  }
  for (const skipped of r.repairsSkipped ?? []) lines.push(`warning: a repair after the route failed and was dropped (${skipped})`);
  if (r.islandsLeft) lines.push(`warning: ${r.islandsLeft} piece(s) of pour still touch nothing of their net`);
  const widths = describePowerWidths(r);
  if (widths) lines.push(widths);
  if (r.erc) {
    lines.push(
      r.erc.error
        ? `warning: ERC could not run on the schematic (${r.erc.error}); the board was judged on DRC alone`
        : r.erc.ok
          ? 'the schematic passes ERC'
          : `warning: the schematic has ${r.erc.findings} ERC finding(s) (${r.erc.types.join(', ')}); routing does not change it, so they do not block the write`,
    );
  }
  if (r.unroutedConnections.length) lines.push('still unrouted:', ...r.unroutedConnections.map((c) => `  ${c}`));
  return lines.join('\n');
}
