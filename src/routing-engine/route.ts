/**
 * routeBoard (add-autoroute-stage, design D2 to D4): route a placed board on
 * a scratch copy and return its text with only the new copper spliced in.
 *
 *   scratch copy beside the project's rule files
 *   -> refresh pour fills (the router sees planes, not stale fills)
 *   -> export DSN (existing copper fixed) -> router -> import SES
 *   -> splice new copper into the original text -> refresh fills again
 *   -> read the result back through KiCad and compare with the import
 *
 * Never writes the design file; callers decide whether to.
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runDrc } from '../kicad/cli.js';
import type { CheckReport, Violation } from '../kicad/report.js';
import { hasPours, inScratchProject, refreshZoneFills, spliceRegressions, ZoneRefillUnavailableError } from '../kicad/zones.js';
import { adapterFor, discoverRouter } from './discovery.js';
import { RouteError, RouterUnavailableError } from './errors.js';
import { routerEnv } from './process.js';
import { assertSpliceFormat, spliceRoutedCopper } from './splice.js';
import { addGroundVias, clearSpokes, dropDangling, exportDsn, importSes, stitchIslands } from './specctra.js';
import { ROUTER_DEFAULTS, type RouteOptions, type RouteResult, type RouterAdapter, type RouterAvailability, type RouterEnv } from './types.js';

const RULE_FILES = ['.kicad_pro', '.kicad_dru'];

/**
 * sha256 of a DSN with what varies by machine normalised: the first line,
 * which names the scratch path (quoted or not), and the KiCad build string
 * in `(host_version "…")`, which differs between builds of one release.
 */
export function dsnHash(dsn: string): string {
  const normal = dsn.replace(/^\(pcb\s+(?:"[^"]*"|\S+)/, '(pcb "board.dsn"').replace(/\(host_version\s+(?:"[^"]*"|[^)\s]+)\)/, '(host_version "")');
  return createHash('sha256').update(normal).digest('hex');
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** At most this many pads still starved after the stitch get a second routing pass (design D2). */
const REROUTE_MAX_PADS = 10;

/** A later router pass (round starved pads, or at class widths) is not started with less time than this left of router.timeoutSec. */
const LATER_PASS_MIN_MS = 60_000;

/**
 * router.timeoutSec as a budget only the router's own runs draw on (design D9):
 * each run is given what is left and charged the time it took, while
 * exporting, DRC, refills and the repair steps around it are not charged.
 */
export interface RouterBudget {
  /** Whole seconds left for the router. */
  secondsLeft(): number;
  /** Milliseconds left for the router. */
  msLeft(): number;
  /** Run one router call, charging its wall-clock time to the budget. */
  charge<T>(run: () => Promise<T>): Promise<T>;
}

export function routerBudget(timeoutSec: number, now: () => number = Date.now): RouterBudget {
  let left = timeoutSec * 1000;
  return {
    secondsLeft: () => Math.floor(left / 1000),
    msLeft: () => left,
    charge: async (run) => {
      const t0 = now();
      try {
        return await run();
      } finally {
        left -= now() - t0;
      }
    },
  };
}

/**
 * Refresh pour fills on `text` beside `scratch`'s rule files. Unavailable
 * refill (KiCad 8, teardrop zones) keeps stored fills and says so; any other
 * refill failure fails the route (#523's rule: never fall back on a real error).
 */
async function refreshed(scratch: string, text: string): Promise<{ text: string; refreshed: boolean; report: CheckReport | null; why?: string }> {
  if (!hasPours(text)) return { text, refreshed: true, report: null };
  try {
    const r = await refreshZoneFills(scratch, text);
    return { text: r.text, refreshed: true, report: r.report };
  } catch (e) {
    if (e instanceof ZoneRefillUnavailableError) return { text, refreshed: false, report: null, why: e.message };
    throw new RouteError(`the pour fills could not be refreshed around the routed copper: ${(e as Error).message}`);
  }
}

/**
 * KiCad's DRC of `board`, a failure to produce one (a board that will not
 * load, a crash, a timeout) failing the route rather than escaping as a
 * plain Error past the callers that turn a RouteError into a failed attempt.
 */
async function checkedDrc(board: string, what: string): Promise<CheckReport> {
  try {
    return await runDrc(board);
  } catch (e) {
    throw new RouteError(`KiCad could not check the ${what}: ${(e as Error).message}`);
  }
}

/** The DRC of a board text beside `scratch`'s rule files, using the scratch path itself. */
async function drcOf(scratch: string, text: string, what: string): Promise<CheckReport> {
  await writeFile(scratch, text, 'utf8');
  return checkedDrc(scratch, what);
}

/**
 * The DRC finding types where `after` has a finding `before` did not, as
 * `type (n vs m)`. Findings are matched by type and their items (description
 * and position), as a multiset, so a new finding is not hidden by an old one
 * of the same type going away: the route that joins a dangling stub and
 * leaves another elsewhere still adds a finding.
 */
export function newFindings(after: CheckReport, before: CheckReport): string[] {
  const all = (r: CheckReport): Violation[] => [...r.violations, ...(r.intrinsic ?? [])];
  // an island of pour has no stable place: refilled, the pieces a zone keeps
  // move, so it is matched by its zone alone (a zone may not gain islands)
  const placeless = new Set(['isolated_copper']);
  const key = (v: Violation): string =>
    `${v.type}\u0000${v.items
      .map((i) => (placeless.has(v.type) ? i.description : `${i.description}@${i.x ?? ''},${i.y ?? ''}`))
      .sort()
      .join('\u0000')}`;
  const left = new Map<string, number>();
  for (const v of all(before)) left.set(key(v), (left.get(key(v)) ?? 0) + 1);
  const fresh = new Set<string>();
  for (const v of all(after)) {
    const n = left.get(key(v)) ?? 0;
    if (n > 0) left.set(key(v), n - 1);
    else fresh.add(v.type);
  }
  const count = (r: CheckReport, type: string): number => all(r).filter((v) => v.type === type).length;
  return [...fresh].sort().map((type) => `${type} (${count(after, type)} vs ${count(before, type)})`);
}

/**
 * The thermal pads a DRC finds starved that the start board did not, as
 * `<ref>:<pad>:<layer>` for the stitch: from findings such as "Thermal relief
 * connection to zone incomplete (layer B.Cu; ...)" naming "PTH pad 8 [GND] of U2".
 */
export function starvedPads(report: CheckReport, start: CheckReport): string[] {
  const keys = (r: CheckReport): string[] =>
    r.violations.flatMap((v) => {
      if (v.type !== 'starved_thermal') return [];
      // a renamed copper layer may hold spaces ("Power Plane"): up to the ; or )
      const layer = /\(layer ([^;)]+?)\s*[;)]/.exec(v.description)?.[1];
      return v.items.flatMap((i) => {
        const pad = /\bpad (\S+) \[[^\]]*\] of (\S+)/i.exec(i.description);
        return pad && layer ? [`${pad[2]}:${pad[1]}:${layer}`] : [];
      });
    });
  const before = new Set(keys(start));
  return [...new Set(keys(report))].filter((k) => !before.has(k)).sort();
}

/**
 * Is a clean route worth writing? When it connects something, or leaves
 * nothing unrouted and changes the board: a board whose pours only connect it
 * once refilled is written refilled, as every caller does (design D6).
 * An already-routed board the route leaves as it was is not rewritten.
 */
export function worthWriting(unroutedBefore: number, unroutedAfter: number, before: string, routed: string): boolean {
  return unroutedAfter < unroutedBefore || (unroutedAfter === 0 && routed !== before);
}

/**
 * One sentence on stale pour fills (design D4), for every caller's report;
 * empty when the pours were refilled around the route.
 */
export function describeFills(r: Pick<RouteResult, 'fillsRefreshed' | 'fillsNotRefreshed'>): string {
  if (r.fillsRefreshed) return '';
  return `the pours could not be refilled around the route (${r.fillsNotRefreshed ?? 'unavailable here'}), so it was checked against their stored fills: refill them in KiCad and run DRC before relying on it.`;
}

/**
 * One sentence on the power nets' widths (design D8), for a route's report,
 * the auto_route reply and Draft quality; empty when there were none.
 */
export function describePowerWidths(r: Pick<RouteResult, 'widened' | 'powerAtMinimum' | 'widthsDropped'>): string {
  const widened = Object.entries(r.widened ?? {});
  const parts: string[] = [];
  if (widened.length) parts.push(`power nets routed wider than their net class: ${widened.map(([net, mm]) => `${net} ${mm} mm`).join(', ')}`);
  if (r.powerAtMinimum?.length) {
    parts.push(`power nets left at their net class's width, a pad on them being too narrow for a wider track: ${r.powerAtMinimum.join(', ')} (set their class if they carry current)`);
  }
  if (r.widthsDropped?.length) {
    parts.push(`power nets left at their net class's width because routing them wider added DRC findings: ${r.widthsDropped.join(', ')} (set their class if they carry current)`);
  }
  return parts.length ? parts.join('; ') + '.' : '';
}

/**
 * The nets whose pour a DRC finds split: an unrouted connection with a pour
 * piece at either end ("GND: a zone at (157.5, 79.6) to a zone at ..."). The
 * stitch tries a via in each of their smaller pieces.
 */
export function splitPours(report: CheckReport): string[] {
  const nets = new Set<string>();
  for (const c of report.unroutedConnections ?? []) {
    const m = /^(.*): (.*) to (.*)$/.exec(c);
    if (m && (m[2]!.startsWith('a zone') || m[3]!.startsWith('a zone'))) nets.add(m[1]!);
  }
  return [...nets].sort();
}

/**
 * Route the board at `boardPath` (or `text`, its content when the caller holds it).
 * Throws RouterUnavailableError before anything is exported when no router can
 * run, RouteError before anything is exported when the board is in a format
 * older than KiCad 8's, and RouteError when routing, the splice or the
 * read-back fails: any other failure on the way is reported as a RouteError too.
 */
export async function routeBoard(boardPath: string, text?: string, opts: RouteOptions = {}): Promise<RouteResult> {
  const config = opts.config ?? {};
  const env: RouterEnv = routerEnv(config, opts.env);
  const availability = opts.availability ?? (await discoverRouter(config, opts.env));
  if (!availability.ok) throw new RouterUnavailableError(availability.missing);
  const adapter = opts.adapter ?? adapterFor(config);
  const settings = {
    threads: config.threads ?? ROUTER_DEFAULTS.threads,
    maxPasses: config.maxPasses ?? ROUTER_DEFAULTS.maxPasses,
    timeoutSec: config.timeoutSec ?? ROUTER_DEFAULTS.timeoutSec,
  };
  // router.timeoutSec is shared by every router run in one route (the main
  // route, a second pass round starved pads, a route at class widths): each run
  // gets what is left, and a later one is skipped when too little is. Exporting,
  // DRC, refills and the repair steps have their own timeouts on top, and are
  // not charged to it
  const budget = routerBudget(settings.timeoutSec);
  const ground = { on: config.groundVias !== false, pitchMm: config.groundViaPitchMm, powerWidths: config.powerWidths !== false };
  const original = text ?? (await readFile(boardPath, 'utf8'));
  // the splice refuses a board older than KiCad 8 only after the export and the router have run: refuse it now
  assertSpliceFormat(original);

  try {
    const first = await routeInScratch(boardPath, original, env, availability, adapter, settings, ground, budget);
    // wider power tracks can crowd a dense board into a route that adds a DRC
    // finding (DMX baseboard: 7 starved GND pads): route once more without
    // them, and keep whichever route is better
    if (!ground.powerWidths || !first.introduced.length || !Object.keys(first.widened ?? {}).length) return first;
    if (budget.msLeft() < LATER_PASS_MIN_MS) return first;
    let plain: RouteResult;
    try {
      plain = await routeInScratch(boardPath, original, env, availability, adapter, settings, { ...ground, powerWidths: false }, budget);
    } catch (e) {
      // out of time, or a failure on the way: the first route stands
      if (e instanceof RouteError) return first;
      throw e;
    }
    const better =
      (plain.introduced.length === 0 && first.introduced.length > 0) ||
      plain.introduced.length < first.introduced.length ||
      (plain.introduced.length === first.introduced.length && plain.unroutedAfter < first.unroutedAfter);
    return better ? { ...plain, widthsDropped: Object.keys(first.widened ?? {}) } : first;
  } catch (e) {
    if (e instanceof RouteError) throw e;
    throw new RouteError(`routing failed: ${(e as Error).message}`);
  }
}

async function routeInScratch(
  boardPath: string,
  original: string,
  env: RouterEnv,
  availability: Extract<RouterAvailability, { ok: true }>,
  adapter: RouterAdapter,
  settings: { threads: number; maxPasses: number; timeoutSec: number },
  groundSettings: { on: boolean; pitchMm?: number; powerWidths: boolean },
  budget: RouterBudget,
): Promise<RouteResult> {
  return inScratchProject(boardPath, original, async (scratch) => {
    const dir = path.dirname(scratch);
    const stem = path.basename(scratch, '.kicad_pcb');

    // 1. the router sees current fills
    const before = await refreshed(scratch, original);
    const startReport = await drcOf(scratch, before.text, 'board before routing');
    const unroutedBefore = startReport.unrouted ?? 0;

    // 2. export, route, import
    const dsn = path.join(dir, `${stem}.dsn`);
    const ses = path.join(dir, `${stem}.ses`);
    const exported = await exportDsn(env, availability.python, scratch, dsn, [], groundSettings.powerWidths);
    const run = budget.secondsLeft() >= 1 ? await budget.charge(() => adapter.route(dsn, ses, { ...settings, timeoutSec: budget.secondsLeft(), cwd: dir }, env)) : { version: '', exitCode: -1, outputTail: '', timedOut: true };
    if (run.timedOut) {
      throw new RouteError(
        `the router did not finish within router.timeoutSec (${settings.timeoutSec} s) and was stopped, so nothing was written; ` +
          `the board has ${startReport.unrouted ?? 0} connection(s) to route, and a router writes its result only when it finishes: ` +
          `raise router.timeoutSec in .copperhead/config.json to give it longer`,
      );
    }
    if (run.exitCode !== 0 || !existsSync(ses)) {
      throw new RouteError(
        `the router failed (exit ${run.exitCode}${existsSync(ses) ? '' : ', no session written'})${run.outputTail ? `:\n${run.outputTail}` : ''}`,
      );
    }
    // the import is saved beside its own copy of the rule files, under the same stem
    const impDir = path.join(dir, 'imported');
    await mkdir(impDir);
    for (const ext of RULE_FILES) if (existsSync(path.join(dir, stem + ext))) await copyFile(path.join(dir, stem + ext), path.join(impDir, stem + ext));
    const imported = path.join(impDir, `${stem}.kicad_pcb`);
    await importSes(env, availability.python, scratch, ses, imported);

    // 3. splice, refill, read back
    const spliceAndCheck = async () => {
      const importedText = await readFile(imported, 'utf8');
      const splice = spliceRoutedCopper(before.text, importedText);
      const after = await refreshed(scratch, splice.text);
      const report = await drcOf(scratch, after.text, 'routed board');
      const reference = after.refreshed && hasPours(importedText) ? (await refreshed(imported, importedText)).report : await checkedDrc(imported, "router's own copy of the routed board");
      const worse = reference ? spliceRegressions(report, reference) : [];
      if (worse.length) {
        throw new RouteError(`KiCad reads the spliced board differently from the routed copy (${worse.join(', ')}); nothing was written`);
      }
      // what routing made worse, against the same board before routing (unrouted aside: that is the point)
      const introduced = newFindings(report, startReport);
      return { splice, after, report, introduced };
    };
    let checked = await spliceAndCheck();
    // The repairs below are optional: one that fails (a helper that crashes,
    // a read-back KiCad reads differently) is dropped with its copper, and
    // the route as it stood before it is kept, named in repairsSkipped
    const repairsSkipped: string[] = [];
    const optional = async (name: string, backup: string, repair: () => Promise<void>): Promise<void> => {
      await copyFile(imported, backup);
      try {
        await repair();
      } catch (e) {
        await copyFile(backup, imported);
        repairsSkipped.push(`${name}: ${(e as Error).message.split('\n')[0]}`);
      }
    };
    // 4. routed copper that connects nothing is dropped, then one more read-back
    let tidied = 0;
    if (checked.introduced.some((w) => w.startsWith('track_dangling') || w.startsWith('via_dangling'))) {
      const pre = path.join(dir, 'before-route.kicad_pcb');
      await writeFile(pre, before.text, 'utf8');
      await optional('dropping unconnected copper', path.join(dir, 'before-tidy.kicad_pcb'), async () => {
        const removed = (await dropDangling(env, availability.python, imported, pre)).removed;
        if (removed > 0) checked = await spliceAndCheck();
        tidied = removed;
      });
    }
    // 5. thermal pads the route starved, and pours it left split, get stitching vias, then one more read-back
    let stitched = 0;
    let rerouted = 0;
    const starved = checked.introduced.some((w) => w.startsWith('starved_thermal')) ? starvedPads(checked.report, startReport) : [];
    const targets = [...starved, ...splitPours(checked.report).map((net) => `zone:${net}`)];
    if (targets.length) {
      await optional('stitching starved pads and split pours', path.join(dir, 'before-stitch.kicad_pcb'), async () => {
        const stitch = await stitchIslands(env, availability.python, imported, targets);
        if (stitch.stitched > 0) {
          checked = await spliceAndCheck();
          stitched = stitch.stitched;
        }
      });
    }
    // 5b. thermal pads still starved: the routed copper across their spokes is
    // deleted, their spokes are all kept out, and those connections are routed
    // once more; kept only if fewer pads are starved and nothing else is worse
    const starvedLeft = starvedPads(checked.report, startReport);
    if (starvedLeft.length > 0 && starvedLeft.length <= REROUTE_MAX_PADS && budget.msLeft() >= LATER_PASS_MIN_MS) {
      // from the spliced text, in its canonical order: KiCad saves the imported
      // copy in an order that follows random uuids, and a DSN made from it would
      // list wires differently on each run, and route differently
      await writeFile(imported, checked.splice.text, 'utf8');
      const pre = path.join(dir, 'before-route.kicad_pcb');
      if (!existsSync(pre)) await writeFile(pre, before.text, 'utf8');
      const backup = path.join(dir, 'before-reroute.kicad_pcb');
      await optional('a second pass round starved pads', backup, async () => {
        const cleared = await clearSpokes(env, availability.python, imported, pre, starvedLeft);
        if (cleared.removed === 0) return;
        const dsn2 = path.join(impDir, `${stem}-reroute.dsn`);
        const ses2 = path.join(impDir, `${stem}-reroute.ses`);
        await exportDsn(env, availability.python, imported, dsn2, starvedLeft, groundSettings.powerWidths);
        const run2 = await budget.charge(() => adapter.route(dsn2, ses2, { ...settings, timeoutSec: Math.max(1, budget.secondsLeft()), cwd: impDir }, env));
        let kept = false;
        if (!run2.timedOut && run2.exitCode === 0 && existsSync(ses2)) {
          await importSes(env, availability.python, imported, ses2, imported);
          // the second pass leaves stubs like the first: dropped the same way
          await dropDangling(env, availability.python, imported, pre);
          const again = await spliceAndCheck();
          const fewer = starvedPads(again.report, startReport).length < starvedLeft.length;
          const worse = newFindings(again.report, checked.report).filter((w) => !w.startsWith('starved_thermal'));
          if (fewer && !worse.length && (again.report.unrouted ?? 0) <= (checked.report.unrouted ?? 0)) {
            checked = again;
            rerouted = starvedLeft.length - starvedPads(again.report, startReport).length;
            kept = true;
          }
        }
        if (!kept) await copyFile(backup, imported);
      });
    }
    // 6. ground pours stitched across layers, then pieces of pour that touch
    // nothing joined; each kept only if it adds no DRC finding or unrouted
    // connection (an island via can starve a pad elsewhere: DMX baseboard)
    let ground = { groundVias: 0, islandVias: 0, islandsLeft: 0 };
    if (groundSettings.on) {
      await writeFile(imported, checked.splice.text, 'utf8'); // canonical order, as for the second pass
      for (const part of ['grid', 'islands'] as const) {
        const backup = path.join(dir, `before-${part}.kicad_pcb`);
        await optional(part === 'grid' ? 'ground vias' : 'vias joining pieces of pour', backup, async () => {
          const g = await addGroundVias(env, availability.python, imported, groundSettings.pitchMm, part);
          if (part === 'islands') ground.islandsLeft = g.islandsLeft;
          if (g.groundVias + g.islandVias === 0) return;
          const next = await spliceAndCheck();
          if (newFindings(next.report, checked.report).length || (next.report.unrouted ?? 0) > (checked.report.unrouted ?? 0)) {
            await copyFile(backup, imported);
            if (part === 'islands') ground.islandsLeft += g.islandVias;
          } else {
            checked = next;
            ground = { ...ground, groundVias: ground.groundVias + g.groundVias, islandVias: ground.islandVias + g.islandVias };
          }
        });
      }
    }
    const { splice, after, report, introduced } = checked;
    const unroutedAfter = report.unrouted ?? 0;
    return {
      text: after.text,
      report,
      unroutedBefore,
      unroutedAfter,
      outcome: unroutedAfter === 0 ? 'routed' : 'partial',
      added: splice.added,
      identity: {
        engine: adapter.name,
        version: run.version,
        threads: settings.threads,
        maxPasses: settings.maxPasses,
        dsnSha256: dsnHash(await readFile(dsn, 'utf8')),
        sesSha256: sha256(await readFile(ses, 'utf8')),
      },
      fillsRefreshed: before.refreshed && after.refreshed,
      ...(before.refreshed && after.refreshed ? {} : { fillsNotRefreshed: before.why ?? after.why ?? 'the pours could not be refilled here' }),
      introduced,
      stitched,
      tidied,
      rerouted,
      groundVias: ground.groundVias,
      islandVias: ground.islandVias,
      islandsLeft: ground.islandsLeft,
      widened: exported.powerWidened,
      powerAtMinimum: exported.powerAtMinimum,
      ...(repairsSkipped.length ? { repairsSkipped } : {}),
    };
  });
}
