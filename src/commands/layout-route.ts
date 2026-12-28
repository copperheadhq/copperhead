/**
 * The layout-draft route step (add-autoroute-stage, design D6 and D10): after
 * the agent's placement passes its gates, route the board once with the
 * routing engine, and keep the result only when it adds no DRC finding and
 * either connects something or leaves nothing unrouted. A board whose pours
 * only connect it once refilled is kept too: the refilled board is the change.
 * Everything routing-specific reaches create.ts through here.
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { runDrc } from '../kicad/cli.js';
import { formatViolations } from '../kicad/report.js';
import { isDraftQualityHeading } from '../kicad/fab.js';
import { appendChangelog } from '../memory/changelog.js';
import { commitAll } from '../util/git.js';
import { recordRouterRun, type RouterRecord } from '../agent/runmeta.js';
import type { CopperheadConfig } from '../config.js';
import {
  describeMissing,
  discoverRouter,
  describeFills,
  describePowerWidths,
  formatNetClassGaps,
  newFindings,
  layoutBudgets,
  routeBoard,
  RouteError,
  RouterUnavailableError,
  worthWriting,
  type RouterAdapter,
  type MissingPiece,
  type RouterAvailability,
} from '../routing-engine/index.js';

/** The label Draft quality must carry when no router could run (AC-24.15). */
export const UNAVAILABLE_LABEL = 'router unavailable';

/** The label the route step writes for a clean partial route (AC-24.13). */
export const PARTIAL_LABEL = 'Autorouted, partially';

/**
 * Does Draft quality carry the route step's own partial-route label, stating
 * exactly `count` unrouted connections? Only that line counts: a label written
 * when no router was available states the count too, but nothing was routed.
 */
export function namesUnroutedCount(layoutMd: string, count: number): boolean {
  const section = draftQualityBody(layoutMd) ?? '';
  return section
    .split(/\r?\n/)
    .some((line) => line.includes(`**${PARTIAL_LABEL}**`) && new RegExp(`(?<![\\d.])${count} connection\\(s\\) still unrouted\\b`).test(line));
}

/** How Draft quality may name each missing piece. */
const PIECE_NAMES: Record<MissingPiece['what'], RegExp> = {
  java: /\bjava\b/i,
  freerouting: /\bfreerouting\b/i,
  pcbnew: /\bpcbnew\b|\bkicad(?:'s)?\s+python\b/i,
};

/**
 * What the Draft quality section leaves out of the unavailable label
 * (AC-24.15): the label itself, each missing piece by name, how to install
 * it, and the board's unrouted count. Empty when it says all of that. It
 * checks that each is there, not how well it is written (design D10).
 */
export function routerUnavailableGaps(layoutMd: string, missing: MissingPiece[], unrouted: number): string[] {
  const section = draftQualityBody(layoutMd) ?? '';
  const gaps: string[] = [];
  if (!/router\s+(?:was\s+|is\s+)?unavailable/i.test(section)) gaps.push(`the label "${UNAVAILABLE_LABEL}"`);
  for (const m of missing) if (!PIECE_NAMES[m.what].test(section)) gaps.push(`what is missing (${m.what})`);
  if (!/\binstall/i.test(section)) gaps.push('how to install it');
  if (!new RegExp(`(?<![\\d.])${unrouted}(?![\\d.])`).test(section)) gaps.push(`the unrouted count (${unrouted})`);
  return gaps;
}

/** The Draft quality section's body, or null when there is none. */
function draftQualityBody(md: string): string | null {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex(isDraftQualityHeading);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l.trim()));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/** `md` with `lines` added at the end of its Draft quality section (kept line endings). */
export function appendToDraftQuality(md: string, lines: string[]): string {
  const eol = md.includes('\r\n') ? '\r\n' : '\n';
  const all = md.split(/\r?\n/);
  const start = all.findIndex(isDraftQualityHeading);
  if (start < 0) return md;
  let end = all.findIndex((l, i) => i > start && /^##\s/.test(l.trim()));
  if (end < 0) end = all.length;
  // insert after the section's last non-blank line, so the blank line before the next heading stays
  let at = end;
  while (at > start + 1 && all[at - 1]!.trim() === '') at--;
  all.splice(at, 0, '', ...lines);
  return all.join(eol);
}

/** What the stage prompt says about routing on this machine (design D10). */
export function routerPromptNote(availability: RouterAvailability): string {
  if (availability.ok) {
    return (
      `## Routing on this machine\nThe router (${availability.engine} ${availability.version}) is available. After your placement passes, ` +
      'the pipeline routes the board. A route that leaves connections unrouted is kept only when it adds no DRC finding, and Draft quality ' +
      'then names what is left, so place for routability: short, ' +
      'uncrossed connections, and room around dense parts. Put every width or clearance budget recorded with nets into the project ' +
      '.kicad_pro net classes first: the router reads them, and it does not run while one is unmet. After moving parts in a repair, ' +
      'call auto_route to re-route.'
    );
  }
  return (
    `## Routing on this machine\nNo router can run here, so the board stays unrouted for this draft. In the "## Draft quality" section, ` +
    `say "${UNAVAILABLE_LABEL}", why, and how to install it, and give the unrouted count: ${describeMissing(availability.missing)}`
  );
}

export interface RouteStep {
  /**
   * routed: complete, written and committed; routed-partial: a clean partial
   * route written and committed, its unrouted connections named in Draft
   * quality; unavailable: nothing to do; blocked/partial/failed: nothing written.
   */
  status: 'routed' | 'routed-partial' | 'unavailable' | 'blocked' | 'partial' | 'failed';
  /** For blocked/partial/failed: the attempt's failure, naming what to fix. */
  failure?: string;
}

const baseRecord = (engine: string): Omit<RouterRecord, 'outcome'> => ({
  source: 'layout-draft',
  engine,
  version: null,
  threads: null,
  maxPasses: null,
  dsnSha256: null,
  sesSha256: null,
  unroutedBefore: null,
  unroutedAfter: null,
});

/**
 * Route the placed board once (design D6). Writes and commits the board, and a
 * line in Draft quality, only when the route adds no DRC finding and connects
 * something (AC-24.12, AC-24.13); otherwise, and when nothing is left to route,
 * the board is left exactly as the agent's attempt committed it.
 */
export async function routeAfterPlacement(opts: {
  repoRoot: string;
  config: CopperheadConfig;
  runDir: string;
  log: (line: string) => void;
  availability?: RouterAvailability;
  /** A router plug-in other than the configured one (tests). */
  adapter?: RouterAdapter;
  /** The user's own uncommitted files, kept out of the routing commit. */
  commitKeepOut?: string[];
}): Promise<RouteStep> {
  const { repoRoot, config } = opts;
  if (!config.board) return { status: 'failed', failure: 'no board is configured' };
  const boardPath = path.join(repoRoot, config.board);
  const availability = opts.availability ?? (await discoverRouter(config.router ?? {}));
  if (!availability.ok) {
    await recordRouterRun(opts.runDir, { ...baseRecord(availability.engine), outcome: 'unavailable', detail: describeMissing(availability.missing) });
    return { status: 'unavailable' };
  }

  // D8: layout budgets must be in the net classes the router reads
  const project = boardPath.replace(/\.kicad_pcb$/i, '.kicad_pro');
  const budgets = await layoutBudgets(repoRoot, boardPath);
  if ('unreadable' in budgets) {
    const failure = `the router did not run: ${budgets.unreadable}`;
    await recordRouterRun(opts.runDir, { ...baseRecord(availability.engine), outcome: 'blocked', detail: failure });
    return { status: 'blocked', failure };
  }
  const gaps = budgets.gaps;
  if (gaps.length) {
    const failure = `the router did not run: the project's net classes do not meet the layout constraints. Set them in ${path.basename(project)} (net_settings), then finish again:\n${formatNetClassGaps(gaps)}`;
    await recordRouterRun(opts.runDir, { ...baseRecord(availability.engine), outcome: 'blocked', detail: failure });
    return { status: 'blocked', failure };
  }

  // already routed (the agent ran auto_route in its attempt): nothing to add,
  // so no router run, no second Draft quality line, CHANGELOG entry or commit
  const alreadyRouted = async (detail: string): Promise<RouteStep> => {
    await recordRouterRun(opts.runDir, { ...baseRecord(availability.engine), outcome: 'routed', unroutedBefore: 0, unroutedAfter: 0, detail });
    opts.log(`routed: ${detail}`);
    return { status: 'routed' };
  };
  const placed = await runDrc(boardPath).catch(() => null);
  if (placed && placed.unrouted === 0) return alreadyRouted('the placed board has no unrouted connection, so the router did not run');

  const before = await readFile(boardPath, 'utf8');
  let result;
  try {
    result = await routeBoard(boardPath, before, { config: config.router ?? {}, availability, ...(opts.adapter ? { adapter: opts.adapter } : {}) });
  } catch (e) {
    if (e instanceof RouterUnavailableError) return { status: 'unavailable' };
    const failure = `routing failed, and the placed board is unchanged: ${(e as Error).message}`;
    await recordRouterRun(opts.runDir, { ...baseRecord(availability.engine), outcome: 'failed', detail: (e as Error).message });
    if (e instanceof RouteError) return { status: 'failed', failure };
    throw e;
  }
  const record: RouterRecord = {
    source: 'layout-draft',
    outcome: result.outcome,
    engine: result.identity.engine,
    version: result.identity.version,
    threads: result.identity.threads,
    maxPasses: result.identity.maxPasses,
    dsnSha256: result.identity.dsnSha256,
    sesSha256: result.identity.sesSha256,
    unroutedBefore: result.unroutedBefore,
    unroutedAfter: result.unroutedAfter,
  };
  const left = result.report.unroutedConnections ?? [];
  const listed = left.map((c) => `- ${c}`).join('\n');
  // judged on what routing added, as auto_route and copperhead route are: a
  // finding the placed board already had is not the route's (AC-24.12)
  if (result.introduced.length) {
    const failure = `the route adds DRC findings (${result.introduced.join(', ')}), so the placed board is unchanged:\n${formatViolations(result.report)}`;
    await recordRouterRun(opts.runDir, { ...record, outcome: 'failed', detail: failure });
    return { status: 'failed', failure };
  }
  // nothing unrouted, and routing changed nothing (the placed board's DRC
  // could not run above): already routed, so nothing to label or commit
  if (result.unroutedAfter === 0 && !worthWriting(result.unroutedBefore, result.unroutedAfter, before, result.text)) {
    return alreadyRouted('the board has no unrouted connection, and routing left it unchanged');
  }
  if (!worthWriting(result.unroutedBefore, result.unroutedAfter, before, result.text)) {
    const failure =
      `the router (${record.engine} ${record.version}) made no progress (${result.unroutedAfter} connection(s) unrouted before and after), so the placed board is unchanged. ` +
      `Move parts to open a path for these, then finish again (or call auto_route to try in-run):\n${listed}`;
    await recordRouterRun(opts.runDir, { ...record, detail: failure });
    return { status: 'partial', failure };
  }

  // complete, or partial and clean (AC-24.13): write, confirm in place, label, commit
  if ((await readFile(boardPath, 'utf8')) !== before) {
    const failure = `${config.board} changed on disk while it was being routed, so the route was not written`;
    await recordRouterRun(opts.runDir, { ...record, outcome: 'failed', detail: failure });
    return { status: 'failed', failure };
  }
  await writeFile(boardPath, result.text, 'utf8');
  const inPlace = await runDrc(boardPath).catch((e: unknown) => e as Error);
  const worse = inPlace instanceof Error ? [] : newFindings(inPlace, result.report);
  if (inPlace instanceof Error || worse.length || (inPlace.unrouted ?? 0) > result.unroutedAfter) {
    await writeFile(boardPath, before, 'utf8');
    const why =
      inPlace instanceof Error ? inPlace.message : worse.length ? `${worse.join(', ')}\n${formatViolations(inPlace)}` : `${inPlace.unrouted} unrouted connection(s), not ${result.unroutedAfter}`;
    const failure = `the routed board did not verify in place, so the placed board is restored: ${why}`;
    await recordRouterRun(opts.runDir, { ...record, outcome: 'failed', detail: failure });
    return { status: 'failed', failure };
  }
  const layoutDoc = path.join(repoRoot, config.docs, 'LAYOUT.md');
  const layoutBefore = existsSync(layoutDoc) ? await readFile(layoutDoc, 'utf8') : null;
  const { segments, arcs, vias } = result.added;
  const complete = result.unroutedAfter === 0;
  const drc = inPlace.ok ? 'DRC clean' : 'the route adds no DRC finding';
  const notes = [describeFills(result), describePowerWidths(result) ? `Track widths: ${describePowerWidths(result)}` : ''].filter(Boolean).join(' ');
  if (layoutBefore !== null) {
    const line = complete
      ? `- **Autorouted** by ${record.engine} ${record.version} (copperhead routing engine): ${segments + arcs} track segment(s) and ${vias} via(s) added; ` +
        `zero unrouted connections; ${drc}. Differential pairs, if any, are routed but not length- or phase-tuned.`
      : `- **${PARTIAL_LABEL}** by ${record.engine} ${record.version} (copperhead routing engine): ${segments + arcs} track segment(s) and ${vias} via(s) added; ` +
        `${result.unroutedAfter} connection(s) still unrouted (${left.join('; ')}); ${drc}. Route those by hand, or move parts and route again.`;
    await writeFile(layoutDoc, appendToDraftQuality(layoutBefore, [notes ? `${line} ${notes}` : line]), 'utf8');
  }
  // the routing commit is a design change of its own, and its CHANGELOG entry
  // is a gate (AGENTS.md invariant 5): if it cannot be written, nothing is committed
  try {
    await appendChangelog(repoRoot, config, {
      changeId: null,
      request: `layout-draft: autorouted with ${record.engine} ${record.version}`,
      files: [config.board!, ...(layoutBefore !== null ? [path.posix.join(config.docs, 'LAYOUT.md')] : [])],
      verification:
        `${segments + arcs} track segment(s) and ${vias} via(s) added by the router; ${result.unroutedBefore - result.unroutedAfter} connection(s) routed, ` +
        `${complete ? 'zero' : result.unroutedAfter} unrouted; ${drc}`,
    });
  } catch (e) {
    await writeFile(boardPath, before, 'utf8');
    if (layoutBefore !== null) await writeFile(layoutDoc, layoutBefore, 'utf8');
    const failure = `the routed board was not committed, and the placed board is restored: its CHANGELOG entry could not be written (${(e as Error).message})`;
    await recordRouterRun(opts.runDir, { ...record, outcome: 'failed', detail: failure });
    return { status: 'failed', failure };
  }
  await commitAll(repoRoot, `copperhead: layout-draft — autorouted with ${record.engine} ${record.version}${complete ? '' : ` (${result.unroutedAfter} unrouted)`}`, { keepOut: opts.commitKeepOut });
  await recordRouterRun(opts.runDir, record);
  opts.log(
    complete
      ? `routed: ${result.unroutedBefore} connection(s) by ${record.engine} ${record.version}, ${drc}`
      : `routed ${result.unroutedBefore - result.unroutedAfter} of ${result.unroutedBefore} connection(s) by ${record.engine} ${record.version}; ${result.unroutedAfter} left, named in Draft quality`,
  );
  return { status: complete ? 'routed' : 'routed-partial' };
}
