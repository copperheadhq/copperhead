/**
 * DSN export and SES import through KiCad's own pcbnew (design D1), by way
 * of specctra-helper.py run with KiCad's interpreter in isolated mode. Only
 * ever called on scratch copies.
 */
import { helperPath, lastJson } from './discovery.js';
import { RouteError } from './errors.js';
import type { KicadPython, RouterEnv } from './types.js';

const HELPER_TIMEOUT_MS = 300_000;

async function helper(env: RouterEnv, python: KicadPython, args: string[], what: string): Promise<Record<string, unknown>> {
  const res = await env.run(python.path, ['-I', helperPath(env.exists), ...args], { timeoutMs: HELPER_TIMEOUT_MS });
  const reply = lastJson(res.stdout);
  if (res.timedOut) throw new RouteError(`${what} did not finish within ${HELPER_TIMEOUT_MS / 1000} s`);
  if (res.exitCode !== 0 || !reply?.ok) {
    throw new RouteError(`${what} failed: ${String(reply?.error ?? (res.stderr.trim().split(/\r?\n/).pop() || `exit ${res.exitCode}`))}`);
  }
  return reply;
}

/**
 * Export `board` (a scratch copy) to `dsn`, existing copper written as fixed
 * wiring. Returns how many items were fixed, how many thermal spokes were
 * kept out of the router's reach, the inner layers made costly for tracks
 * because they are mostly pour, how many nets moved into a class that
 * covers a pad's own clearance, and the power nets widened (net: mm) or left
 * at their class's width because a pad on them is narrower. Pads in `reserve`
 * (`<ref>:<pad>:<layer>`) have all four thermal spokes kept out.
 */
export async function exportDsn(
  env: RouterEnv,
  python: KicadPython,
  board: string,
  dsn: string,
  reserve: string[] = [],
  powerWidths = true,
): Promise<{ fixed: number; spokeKeepouts: number; planeCosts: string[]; padClearanceNets: number; powerWidened: Record<string, number>; powerAtMinimum: string[] }> {
  const reply = await helper(env, python, ['export', board, dsn, ...(powerWidths ? [] : ['--no-power-widths']), ...reserve], 'the Specctra DSN export');
  return {
    fixed: Number(reply.locked ?? 0),
    spokeKeepouts: Number(reply.spoke_keepouts ?? 0),
    planeCosts: Array.isArray(reply.plane_costs) ? reply.plane_costs.map(String) : [],
    padClearanceNets: Number(reply.pad_clearance_nets ?? 0),
    powerWidened: Object.fromEntries(Object.entries((reply.power_widened ?? {}) as Record<string, unknown>).map(([net, mm]) => [net, Number(mm)])),
    powerAtMinimum: Array.isArray(reply.power_at_minimum) ? reply.power_at_minimum.map(String) : [],
  };
}

/** Import `ses` into `board` (a scratch copy) and save the result as `out`, in KiCad's current format. */
export async function importSes(env: RouterEnv, python: KicadPython, board: string, ses: string, out: string): Promise<void> {
  await helper(env, python, ['import', board, ses, out], 'the Specctra session import');
}

/**
 * Give starved thermal pads (`<ref>:<pad>:<layer>`, from the read-back DRC)
 * stitching vias to the pour on another layer, in place on `board` (the
 * imported scratch copy). Returns how many vias were added and how many pads
 * are still short of spokes.
 */
export async function stitchIslands(env: RouterEnv, python: KicadPython, board: string, pads: string[]): Promise<{ stitched: number; unstitched: number }> {
  const reply = await helper(env, python, ['stitch', board, board, ...pads], 'the thermal stitch');
  return { stitched: Number(reply.stitched ?? 0), unstitched: Number(reply.unstitched ?? 0) };
}

/**
 * Delete the routed copper of `board` (the imported scratch copy) that crosses
 * the thermal spokes of `pads` (`<ref>:<pad>:<layer>`), in place, leaving every
 * item already in `before`. For the pass that routes around boxed-in pads.
 */
export async function clearSpokes(env: RouterEnv, python: KicadPython, board: string, before: string, pads: string[]): Promise<{ removed: number }> {
  const reply = await helper(env, python, ['clear-spokes', board, before, board, ...pads], 'clearing the starved pads\' spokes');
  return { removed: Number(reply.removed ?? 0) };
}

/**
 * Stitch the ground pours of `board` (the imported scratch copy) across
 * layers with a grid of vias, and join pieces of pour that touch nothing of
 * their net, in place. `pitchMm` overrides the pitch taken from the board's
 * area.
 */
export async function addGroundVias(
  env: RouterEnv,
  python: KicadPython,
  board: string,
  pitchMm?: number,
  part: 'grid' | 'islands' | 'both' = 'both',
): Promise<{ groundVias: number; islandVias: number; islandsLeft: number }> {
  const reply = await helper(env, python, ['ground', board, board, pitchMm ? String(pitchMm) : 'auto', part], 'the ground stitching');
  return { groundVias: Number(reply.ground_vias ?? 0), islandVias: Number(reply.island_vias ?? 0), islandsLeft: Number(reply.islands_left ?? 0) };
}

/**
 * Drop the routed tracks and vias that connect nothing from `board` (the
 * imported scratch copy), in place, leaving every item already in `before`.
 */
export async function dropDangling(env: RouterEnv, python: KicadPython, board: string, before: string): Promise<{ removed: number }> {
  const reply = await helper(env, python, ['tidy', board, before, board], 'the dangling copper tidy');
  return { removed: Number(reply.removed ?? 0) };
}
