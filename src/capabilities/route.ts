/**
 * The `auto_route` tool (add-autoroute-stage, design D7): route the board's
 * unrouted connections with the routing engine and write only new copper,
 * as an ordinary board edit (touched, owes a passing run_drc, rolled back
 * with the run). Never writes on a failed, blocked or unclean route.
 *
 * Within a run (#590) it routes only a finished placement: it refuses while
 * the run's own edits have added DRC findings the board did not have at the
 * start of the run. Copper it routed earlier in the run that moved parts have
 * since left dangling or shorting is removed first, and the board is routed
 * again without it; copper the board had at the start is never removed.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { runDrc } from '../kicad/cli.js';
import { formatViolations, type CheckReport } from '../kicad/report.js';
import { inScratchProject } from '../kicad/zones.js';
import { recordRouterRun, type RouterRecord } from '../agent/runmeta.js';
import type { RunContext } from '../agent/context.js';
import { describeFills, describeMissing, describePowerWidths, discoverRouter, dropCopperAddedSince, formatNetClassGaps, layoutBudgets, newFindings, routeBoard, RouteError, worthWriting } from '../routing-engine/index.js';
import { markTouched } from './helpers.js';

const blank = (engine: string): Omit<RouterRecord, 'outcome'> => ({
  source: 'auto_route',
  engine,
  version: null,
  threads: null,
  maxPasses: null,
  dsnSha256: null,
  sesSha256: null,
  unroutedBefore: null,
  unroutedAfter: null,
});

export async function autoRoute(ctx: RunContext, rel: string, boardPath: string): Promise<{ ok: boolean; text: string }> {
  const runDir = ctx.transcript.dir;
  const config = ctx.config.router ?? {};
  const availability = await discoverRouter(config);
  if (!availability.ok) {
    const why = describeMissing(availability.missing);
    await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'unavailable', detail: why });
    return { ok: false, text: `not routed; the board was not changed. ${why}` };
  }
  const budgets = await layoutBudgets(ctx.repoRoot, boardPath);
  if ('unreadable' in budgets) {
    await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'blocked', detail: budgets.unreadable });
    return { ok: false, text: `not routed; the board was not changed. ${budgets.unreadable}` };
  }
  const gaps = budgets.gaps;
  if (gaps.length) {
    const why = formatNetClassGaps(gaps);
    await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'blocked', detail: why });
    return { ok: false, text: `not routed; the board was not changed. Set these net classes in the project .kicad_pro first:\n${why}` };
  }
  const current = await readFile(boardPath, 'utf8');
  let placed = await runDrc(boardPath).catch(() => null);
  const start = typeof ctx.boardAtStart === 'string' ? ctx.boardAtStart : null;
  // copper routed earlier in this run that moved parts left dangling or
  // shorting: routed again from the board without it (#590)
  let input = current;
  let cleared = 0;
  if (start !== null && placed) {
    const strip = dropCopperAddedSince(current, start);
    if (strip.removed > 0) {
      const without = await drcOfText(boardPath, strip.text);
      if (without && newFindings(placed, without).length) {
        input = strip.text;
        cleared = strip.removed;
        placed = without;
      }
    }
  }
  // nothing unrouted in place: no router run, and no edit for run_drc to owe
  if (!cleared && placed && placed.unrouted === 0) {
    await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'routed', unroutedBefore: 0, unroutedAfter: 0, detail: 'nothing unrouted; the router did not run' });
    return { ok: true, text: `nothing to route: ${rel} has no unrouted connection, so the router did not run and the board was not changed.` };
  }
  // a finished placement only: findings the run's own edits added (silkscreen
  // aside, which routing cannot touch) are the placement's to fix first (#590)
  if (start !== null && placed) {
    const atStart = start === current ? placed : await startDrcOf(ctx, boardPath, start);
    const added = atStart ? placementAdded(placed, atStart) : [];
    if (added.length) {
      const why = `this run's edits added DRC findings the board did not have at the start (${added.join(', ')})`;
      await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'blocked', detail: `${why}; the router did not run` });
      const stale = added.some((w) => /^(track_dangling|via_dangling|shorting_items)/.test(w))
        ? ' Tracks a moved part left behind are among them: auto_route clears only copper it routed earlier in this run, so delete the others with edit_file or move the part back.'
        : '';
      return {
        ok: false,
        text: `not routed; the board was not changed: finish placement first. ${why[0]!.toUpperCase()}${why.slice(1)}: fix them, run run_drc, then call auto_route.${stale} The pipeline routes the board itself once the placement passes and you finish.\n${formatViolations(placed)}`,
      };
    }
  }
  const before = input;
  let r;
  try {
    r = await routeBoard(boardPath, before, { config, availability });
  } catch (e) {
    if (!(e instanceof RouteError)) throw e;
    await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'failed', detail: e.message });
    return { ok: false, text: `not routed; the board was not changed. ${e.message}` };
  }
  const record: RouterRecord = {
    source: 'auto_route',
    outcome: r.outcome,
    engine: r.identity.engine,
    version: r.identity.version,
    threads: r.identity.threads,
    maxPasses: r.identity.maxPasses,
    dsnSha256: r.identity.dsnSha256,
    sesSha256: r.identity.sesSha256,
    unroutedBefore: r.unroutedBefore,
    unroutedAfter: r.unroutedAfter,
    ...(cleared ? { detail: `cleared ${cleared} copper item(s) routed earlier in the run that moved parts had left dangling or shorting` } : {}),
  };
  const left = r.report.unroutedConnections ?? [];
  const leftText = left.length ? `\nStill unrouted:\n${left.map((c) => `- ${c}`).join('\n')}` : '';
  // judged on what routing added, not on findings the board already had
  if (r.introduced.length) {
    await recordRouterRun(runDir, { ...record, outcome: 'failed', detail: `the route adds DRC findings: ${r.introduced.join(', ')}` });
    return { ok: false, text: `not routed; the board was not changed: the route would add DRC findings (${r.introduced.join(', ')}).\n${formatViolations(r.report)}` };
  }
  // a board whose pours only connect it once refilled is written refilled (design D6)
  // after clearing stale copper the board differs from the file anyway: a route
  // that connects something, or leaves nothing unrouted, is written
  const progress = cleared ? r.unroutedAfter < r.unroutedBefore || r.unroutedAfter === 0 : worthWriting(r.unroutedBefore, r.unroutedAfter, before, r.text);
  if (!progress) {
    if (r.unroutedAfter === 0) {
      await recordRouterRun(runDir, { ...record, detail: 'nothing to route; nothing written' });
      return { ok: true, text: `nothing to route: ${rel} has no unrouted connection once its pours are refilled, and routing left it unchanged.` };
    }
    const what =
      r.unroutedAfter > r.unroutedBefore
        ? `the route leaves more connections unrouted (${r.unroutedBefore} before, ${r.unroutedAfter} after)`
        : `the router made no progress (${r.unroutedBefore} unrouted before and after)`;
    await recordRouterRun(runDir, { ...record, detail: 'no progress; nothing written' });
    return { ok: false, text: `not routed; the board was not changed: ${what}.${leftText}` };
  }
  if ((await readFile(boardPath, 'utf8')) !== current) {
    const why = `${rel} changed on disk while it was being routed`;
    await recordRouterRun(runDir, { ...record, outcome: 'failed', detail: `${why}; nothing written` });
    return { ok: false, text: `not routed; the board was not changed: ${why}, so writing the route would discard that edit. Call auto_route again.` };
  }
  await writeFile(boardPath, r.text, 'utf8');
  markTouched(ctx, rel);
  await recordRouterRun(runDir, record);
  const { segments, arcs, vias } = r.added;
  return {
    ok: true,
    text:
      (cleared
        ? `cleared ${cleared} track(s) and via(s) routed earlier in this run, which moved parts had left dangling or shorting, and routed again without them. `
        : '') +
      `routed with ${r.identity.engine} ${r.identity.version}: ${segments + arcs} track segment(s) and ${vias} via(s) added; ` +
      `unrouted ${r.unroutedBefore} -> ${r.unroutedAfter}. ` +
      // with pours, KiCad's refill rewrites their fills too: say so rather than claim only copper changed
      (/\(zone\b/.test(r.text) && r.fillsRefreshed
        ? 'Only new tracks and vias were added, and KiCad refilled the copper pours around them; the route adds no DRC finding'
        : 'Only new copper was written, and it adds no DRC finding') +
      `${r.report.ok ? '' : ' (the board had findings of its own before routing, which run_drc still reports)'}. Run run_drc to check the board.` +
      `${describeFills(r) ? ` Warning: ${describeFills(r)}` : ''}` +
      `${describePowerWidths(r) ? ` ${describePowerWidths(r)}` : ''}${leftText}`,
  };
}

/** KiCad's DRC of board text beside the project's rule files; null when KiCad cannot check it. */
async function drcOfText(boardPath: string, text: string): Promise<CheckReport | null> {
  return inScratchProject(boardPath, text, (scratch) => runDrc(scratch)).catch(() => null);
}

/** The DRC of the board as the run started, computed once per run. */
async function startDrcOf(ctx: RunContext, boardPath: string, start: string): Promise<CheckReport | null> {
  if (ctx.startDrc === undefined) ctx.startDrc = await drcOfText(boardPath, start);
  return ctx.startDrc;
}

/**
 * The DRC findings a run's placement added against the board at the start of
 * the run (#590): silkscreen aside, which routing cannot touch, and findings
 * inside a single library footprint aside, which move with it and which the
 * agent cannot fix (they are matched by position, so a moved footprint's
 * would otherwise look new).
 */
export function placementAdded(placed: CheckReport, atStart: CheckReport): string[] {
  return newFindings({ ...placed, intrinsic: [] }, { ...atStart, intrinsic: [] }).filter((w) => !w.startsWith('silk_'));
}
