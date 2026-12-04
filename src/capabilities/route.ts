/**
 * The `auto_route` tool (add-autoroute-stage, design D7): route the board's
 * unrouted connections with the routing engine and write only new copper,
 * as an ordinary board edit (touched, owes a passing run_drc, rolled back
 * with the run). Never writes on a failed, blocked or unclean route.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { formatViolations } from '../kicad/report.js';
import { loadConstraints } from '../memory/constraints.js';
import { recordRouterRun, type RouterRecord } from '../agent/runmeta.js';
import type { RunContext } from '../agent/context.js';
import { describeMissing, discoverRouter, formatNetClassGaps, netClassGaps, routeBoard, RouteError } from '../routing-engine/index.js';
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
  const project = boardPath.replace(/\.kicad_pcb$/i, '.kicad_pro');
  const gaps = existsSync(project) ? netClassGaps(await readFile(project, 'utf8'), await loadConstraints(ctx.repoRoot).catch(() => ({}))) : [];
  if (gaps.length) {
    const why = formatNetClassGaps(gaps);
    await recordRouterRun(runDir, { ...blank(availability.engine), outcome: 'blocked', detail: why });
    return { ok: false, text: `not routed; the board was not changed. Set these net classes in the project .kicad_pro first:\n${why}` };
  }
  let r;
  try {
    r = await routeBoard(boardPath, undefined, { config, availability });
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
  };
  const left = r.report.unroutedConnections ?? [];
  const leftText = left.length ? `\nStill unrouted:\n${left.map((c) => `- ${c}`).join('\n')}` : '';
  // judged on what routing added, not on findings the board already had
  if (r.introduced.length) {
    await recordRouterRun(runDir, { ...record, outcome: 'failed', detail: `the route adds DRC findings: ${r.introduced.join(', ')}` });
    return { ok: false, text: `not routed; the board was not changed: the route would add DRC findings (${r.introduced.join(', ')}).\n${formatViolations(r.report)}` };
  }
  if (r.unroutedAfter >= r.unroutedBefore) {
    await recordRouterRun(runDir, { ...record, detail: 'no progress; nothing written' });
    return { ok: false, text: `not routed; the board was not changed: the router made no progress (${r.unroutedBefore} unrouted before and after).${leftText}` };
  }
  await writeFile(boardPath, r.text, 'utf8');
  markTouched(ctx, rel);
  await recordRouterRun(runDir, record);
  const { segments, arcs, vias } = r.added;
  return {
    ok: true,
    text:
      `routed with ${r.identity.engine} ${r.identity.version}: ${segments + arcs} track segment(s) and ${vias} via(s) added; ` +
      `unrouted ${r.unroutedBefore} -> ${r.unroutedAfter}. Only new copper was written, and it adds no DRC finding` +
      `${r.report.ok ? '' : ' (the board had findings of its own before routing, which run_drc still reports)'}. Run run_drc to check the board.${leftText}`,
  };
}
