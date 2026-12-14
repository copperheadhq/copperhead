import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import type { KicadPython, RouterAdapter, RouterAvailability } from '../src/routing-engine/types.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';
import { seededKicadConfig } from './helpers.js';

/**
 * add-autoroute-stage design D7, AC-24.21 to AC-24.25: `auto_route` is a
 * spec-gated board edit. The routing engine is real (KiCad's pcbnew and
 * kicad-cli); the router is a fake that hands back a recorded session.
 */
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
const BOARD = 'demo-board.kicad_pcb';

const routing = vi.hoisted(() => ({
  available: true,
  session: 'routed.ses',
  python: null as KicadPython | null,
  during: null as (() => Promise<void>) | null,
  stale: null as string | null,
  routeCalls: 0,
  /** Reshapes the engine's result, for counts KiCad gives only on boards the fixtures do not hold. */
  alter: null as ((r: import('../src/routing-engine/types.js').RouteResult, before: string) => import('../src/routing-engine/types.js').RouteResult) | null,
}));
vi.mock('../src/routing-engine/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/routing-engine/index.js')>();
  const fake: RouterAdapter = {
    name: 'fake',
    discover: async () => ({ ok: true, version: 'fake-1' }),
    route: async (_dsn, ses) => {
      await routing.during?.();
      await copyFile(path.join(FIX, routing.session), ses);
      return { version: 'fake-1', exitCode: 0, outputTail: '' };
    },
  };
  const available = (): RouterAvailability =>
    routing.available
      ? { ok: true, engine: 'fake', version: 'fake-1', python: routing.python! }
      : { ok: false, engine: 'freerouting', missing: [{ what: 'java', why: 'no Java runtime was found', hint: 'install a Java runtime, version 21 or later' }] };
  return {
    ...real,
    discoverRouter: async () => available(),
    // routing.stale: the engine could not refill the pours (an older kicad-cli), which CI's KiCad never hits
    routeBoard: async (...a: Parameters<typeof real.routeBoard>) => {
      routing.routeCalls++;
      const routed = await real.routeBoard(a[0], a[1], { ...a[2], adapter: fake, availability: available() });
      const r = routing.alter ? routing.alter(routed, a[1]!) : routed;
      return routing.stale ? { ...r, fillsRefreshed: false, fillsNotRefreshed: routing.stale } : r;
    },
  };
});

const { availableTools, dispatchTool } = await import('../src/agent/tools.js');
const { runAgentLoop } = await import('../src/agent/loop.js');
const { ObligationsLedger } = await import('../src/agent/ledger.js');
const { Transcript } = await import('../src/agent/transcript.js');
const { loadConfig } = await import('../src/config.js');
const { spliceRoutedCopper } = await import('../src/routing-engine/splice.js');
const { findKicadPython } = await import('../src/routing-engine/discovery.js');
const { routerEnv } = await import('../src/routing-engine/process.js');
const { recordRouterRun } = await import('../src/agent/runmeta.js');
const { runDrc } = await import('../src/kicad/cli.js');
const { dropCopperAddedSince } = await import('../src/routing-engine/splice.js');
type RunContext = import('../src/agent/tools.js').RunContext;
type Msg = import('../src/agent/types.js').Msg;
type Provider = import('../src/agent/types.js').Provider;
type Turn = import('../src/agent/types.js').Turn;

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const fixture = (f: string): string => readFileSync(path.join(FIX, f), 'utf8');
/** The placed board with the partial session's copper: two connections left (SIG_IN and the U1 leg of /DIV). */
const partlyRouted = (): string => spliceRoutedCopper(fixture('placed.kicad_pcb'), fixture('imported-partial.kicad_pcb')).text;

let seeded: { dir: string; cleanup: () => Promise<void> } | null = null;
const savedConfigHome = process.env.KICAD_CONFIG_HOME;
const dirs: string[] = [];
beforeAll(async () => {
  const found = await findKicadPython(routerEnv());
  routing.python = found.ok ? found.python : null;
  seeded = await seededKicadConfig((await footprintSearchDirs())[0]!);
  process.env.KICAD_CONFIG_HOME = seeded.dir;
}, 120_000);
afterAll(async () => {
  if (savedConfigHome === undefined) delete process.env.KICAD_CONFIG_HOME;
  else process.env.KICAD_CONFIG_HOME = savedConfigHome;
  await seeded?.cleanup();
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});
beforeEach(() => {
  routing.available = true;
  routing.session = 'routed.ses';
  routing.during = null;
  routing.stale = null;
  routing.routeCalls = 0;
  routing.alter = null;
});

async function repoWith(board: string, git = false): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-autoroute-tool-'));
  dirs.push(repo);
  await writeFile(path.join(repo, BOARD), board, 'utf8');
  await copyFile(path.join(FIX, 'placed.kicad_pro'), path.join(repo, 'demo-board.kicad_pro'));
  await copyFile(path.join(FIX, 'placed.kicad_dru'), path.join(repo, 'demo-board.kicad_dru'));
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ board: BOARD }), 'utf8');
  if (git) {
    await writeFile(path.join(repo, '.gitignore'), '.env\n.copperhead/runs/\n', 'utf8');
    await execa('git', ['init', '-q'], { cwd: repo });
    await execa('git', ['config', 'user.email', 'test@copperhead.local'], { cwd: repo });
    await execa('git', ['config', 'user.name', 'copperhead-test'], { cwd: repo });
    await execa('git', ['add', '-A'], { cwd: repo });
    await execa('git', ['commit', '-q', '-m', 'fixture'], { cwd: repo });
  }
  return repo;
}

async function makeCtx(repo: string, unlocked: boolean): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'test-run',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: unlocked,
    changeId: null,
    proposalValidated: unlocked,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    boardAtStart: await readFile(path.join(repo, BOARD), 'utf8'),
    lastLegibility: null,
    lastScore: null,
    repairCycles: 0,
    finishRequest: null,
  };
}

describe('auto_route tool (AC-24.21 to AC-24.25)', { timeout: 300_000 }, () => {
  it('is absent until edits unlock (AC-24.21)', async () => {
    const repo = await repoWith(fixture('placed.kicad_pcb'));
    expect(availableTools(await makeCtx(repo, false)).map((t) => t.name)).not.toContain('auto_route');
    expect(availableTools(await makeCtx(repo, true)).map((t) => t.name)).toContain('auto_route');
  });

  it('re-routes what is left, writes only new copper, and owes a run_drc (AC-24.22, AC-24.25)', async (t) => {
    if (!routing.python) return t.skip();
    const start = partlyRouted();
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    const out = await dispatchTool(ctx, 'auto_route', {});
    expect(out).toMatch(/^routed with fake fake-1: 6 track segment\(s\) and 2 via\(s\) added; unrouted 2 -> 0\. Only new copper was written, and it adds no DRC finding\. Run run_drc to check the board\.$/);
    const board = await readFile(path.join(repo, BOARD), 'utf8');
    expect(board.startsWith(start.slice(0, start.lastIndexOf(')')))).toBe(true);
    expect(ctx.filesTouched.has(BOARD)).toBe(true);
    expect(ctx.lastDrc).toBeNull();
    expect(await dispatchTool(ctx, 'finish', { outcome: 'done', summary: 'routed' })).toMatch(/run_drc|DRC/);
    // the router run is recorded in the run's transcript (AC-24.25)
    const events = (await readFile(ctx.transcript.jsonlPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    const rec = events.find((e) => e.type === 'router')!.data;
    expect(rec).toMatchObject({ source: 'auto_route', outcome: 'routed', engine: 'fake', version: 'fake-1', threads: 1, maxPasses: 20, unroutedBefore: 2, unroutedAfter: 0 });
    expect(rec.dsnSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.sesSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('warns when the pours could not be refilled around the route (review #545, finding 2)', async (t) => {
    if (!routing.python) return t.skip();
    routing.stale = 'kicad-cli 8 has no --refill-zones';
    const repo = await repoWith(partlyRouted());
    const out = await dispatchTool(await makeCtx(repo, true), 'auto_route', {});
    expect(out).toContain(
      'Warning: the pours could not be refilled around the route (kicad-cli 8 has no --refill-zones), so it was checked against their stored fills: refill them in KiCad and run DRC before relying on it.',
    );
  });

  it('findings the board already had do not block it (AC-24.22b)', async (t) => {
    if (!routing.python) return t.skip();
    // a stray copper line 0.1 mm from the board edge: a copper_edge_clearance finding of the board's own, far from any route
    const base = partlyRouted();
    const at = base.lastIndexOf(')');
    const start = base.slice(0, at) + '\t(gr_line\n\t\t(start 125 119.9)\n\t\t(end 128 119.9)\n\t\t(stroke\n\t\t\t(width 0.2)\n\t\t\t(type solid)\n\t\t)\n\t\t(layer "F.Cu")\n\t\t(uuid "0e0e0e0e-0000-4000-8000-000000000001")\n\t)\n' + base.slice(at);
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    const out = await dispatchTool(ctx, 'auto_route', {});
    expect(out).toMatch(/^routed with fake fake-1: .*unrouted 2 -> 0\. Only new copper was written, and it adds no DRC finding \(the board had findings of its own before routing, which run_drc still reports\)\./);
    const board = await readFile(path.join(repo, BOARD), 'utf8');
    expect(board.startsWith(start.slice(0, start.lastIndexOf(')')))).toBe(true);
    expect(sha(board)).not.toBe(sha(start));
  });

  it('without a router it writes nothing and says what to install (AC-24.23)', async () => {
    routing.available = false;
    const start = partlyRouted();
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    const out = await dispatchTool(ctx, 'auto_route', {});
    expect(out).toBe('not routed; the board was not changed. router unavailable: java: no Java runtime was found. install a Java runtime, version 21 or later');
    expect(sha(await readFile(path.join(repo, BOARD), 'utf8'))).toBe(sha(start));
    expect(ctx.filesTouched.has(BOARD)).toBe(false);
  });

  it('a constraint registry that will not parse, or constraints with no project file, block it (review #545, finding 5)', async () => {
    const start = partlyRouted();
    const repo = await repoWith(start);
    await writeFile(path.join(repo, '.copperhead', 'constraints.json'), '{ "a": ', 'utf8');
    const out = await dispatchTool(await makeCtx(repo, true), 'auto_route', {});
    expect(out).toMatch(/^not routed; the board was not changed\. \.copperhead[\\/]constraints\.json could not be read/);
    await writeFile(path.join(repo, '.copperhead', 'constraints.json'), JSON.stringify({ 'vcc-width': { kind: 'track-width', nets: ['VCC'], min: 0.5 } }), 'utf8');
    await rm(path.join(repo, 'demo-board.kicad_pro'));
    expect(await dispatchTool(await makeCtx(repo, true), 'auto_route', {})).toContain('vcc-width: net VCC is in net class Default, whose track width is not set');
    expect(sha(await readFile(path.join(repo, BOARD), 'utf8'))).toBe(sha(start));
  });

  it('does not overwrite a board saved while it was being routed (review #545, finding 7)', async (t) => {
    if (!routing.python) return t.skip();
    const repo = await repoWith(partlyRouted());
    const edited = partlyRouted() + '\n';
    routing.during = () => writeFile(path.join(repo, BOARD), edited, 'utf8');
    const run = await makeCtx(repo, true);
    expect(await dispatchTool(run, 'auto_route', {})).toMatch(/^not routed; the board was not changed: demo-board\.kicad_pcb changed on disk while it was being routed/);
    expect(await readFile(path.join(repo, BOARD), 'utf8')).toBe(edited);
    expect(run.filesTouched.has(BOARD)).toBe(false);
  });

  it('writes nothing when the router makes no progress', async (t) => {
    if (!routing.python) return t.skip();
    routing.session = 'partial.ses';
    const start = partlyRouted();
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    expect(await dispatchTool(ctx, 'auto_route', {})).toMatch(/router made no progress \(2 unrouted before and after\)[\s\S]*- SIG_IN: J1\.3 to R1\.1/);
    expect(sha(await readFile(path.join(repo, BOARD), 'utf8'))).toBe(sha(start));
  });

  it('on a board with nothing unrouted, the router does not run and nothing is written (/ship finding 1)', async (t) => {
    if (!routing.python) return t.skip();
    const repo = await repoWith(partlyRouted());
    const first = await makeCtx(repo, true);
    expect(await dispatchTool(first, 'auto_route', {})).toMatch(/unrouted 2 -> 0/);
    const routed = await readFile(path.join(repo, BOARD), 'utf8');
    const ctx = await makeCtx(repo, true);
    const calls = routing.routeCalls;
    expect(await dispatchTool(ctx, 'auto_route', {})).toBe(`nothing to route: ${BOARD} has no unrouted connection, so the router did not run and the board was not changed.`);
    expect(routing.routeCalls).toBe(calls);
    expect(await readFile(path.join(repo, BOARD), 'utf8')).toBe(routed);
    expect(ctx.filesTouched.has(BOARD)).toBe(false);
  });

  it('writes a board whose pours only connect it once refilled, as an edit run_drc must check (/ship finding 1)', async (t) => {
    if (!routing.python) return t.skip();
    // in place two connections are open; the engine, on refilled pours, counts none before or after
    routing.alter = (r) => ({ ...r, unroutedBefore: 0, unroutedAfter: 0, outcome: 'routed' });
    const repo = await repoWith(partlyRouted());
    const ctx = await makeCtx(repo, true);
    expect(await dispatchTool(ctx, 'auto_route', {})).toMatch(/^routed with fake fake-1: .*unrouted 0 -> 0\./);
    expect(await readFile(path.join(repo, BOARD), 'utf8')).not.toBe(partlyRouted());
    expect(ctx.filesTouched.has(BOARD)).toBe(true);
  });

  it('a route that changes nothing on a board with nothing unrouted once refilled writes nothing, and is not a failure (/ship finding 1)', async (t) => {
    if (!routing.python) return t.skip();
    routing.alter = (r, before) => ({ ...r, text: before, unroutedBefore: 0, unroutedAfter: 0, outcome: 'routed', added: { segments: 0, arcs: 0, vias: 0 } });
    const start = partlyRouted();
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    expect(await dispatchTool(ctx, 'auto_route', {})).toBe(`nothing to route: ${BOARD} has no unrouted connection once its pours are refilled, and routing left it unchanged.`);
    expect(sha(await readFile(path.join(repo, BOARD), 'utf8'))).toBe(sha(start));
    expect(ctx.filesTouched.has(BOARD)).toBe(false);
  });

  it('a route that leaves more unrouted than before writes nothing and says so', async (t) => {
    if (!routing.python) return t.skip();
    routing.session = 'partial.ses';
    routing.alter = (r) => ({ ...r, unroutedBefore: 1 });
    const start = partlyRouted();
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    expect(await dispatchTool(ctx, 'auto_route', {})).toMatch(/the route leaves more connections unrouted \(1 before, 2 after\)/);
    expect(sha(await readFile(path.join(repo, BOARD), 'utf8'))).toBe(sha(start));
  });

  it('refuses to route a placement the run left with DRC findings, and does not run the router (#590)', async (t) => {
    if (!routing.python) return t.skip();
    const repo = await repoWith(fixture('placed.kicad_pcb'));
    const ctx = await makeCtx(repo, true);
    // R1 dropped onto R2: the run's own edit adds overlapping courtyards and shorted pads
    expect(await dispatchTool(ctx, 'move_footprint', { ref: 'R1', x: 119.38, y: 102.93, rotation: 0 })).toMatch(/^moved R1/);
    const moved = await readFile(path.join(repo, BOARD), 'utf8');
    const calls = routing.routeCalls;
    const out = await dispatchTool(ctx, 'auto_route', {});
    expect(out).toMatch(/^not routed; the board was not changed: finish placement first\. This run's edits added DRC findings the board did not have at the start \(.*courtyards_overlap.*\): fix them, run run_drc, then call auto_route\./);
    expect(routing.routeCalls).toBe(calls);
    expect(await readFile(path.join(repo, BOARD), 'utf8')).toBe(moved);
    const events = (await readFile(ctx.transcript.jsonlPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    expect(events.find((e) => e.type === 'router')?.data).toMatchObject({ source: 'auto_route', outcome: 'blocked' });
  });

  it('after a part moves on a board it routed, clears its own stale copper and routes again (#590)', async (t) => {
    if (!routing.python) return t.skip();
    const start = fixture('placed.kicad_pcb');
    const repo = await repoWith(start);
    const ctx = await makeCtx(repo, true);
    expect(await dispatchTool(ctx, 'auto_route', {})).toMatch(/unrouted 8 -> 0/);
    // U1 moves after routing: its tracks stay where its pads were
    expect(await dispatchTool(ctx, 'move_footprint', { ref: 'U1', x: 106, y: 114, rotation: 0 })).toMatch(/^moved U1/);
    const movedText = await readFile(path.join(repo, BOARD), 'utf8');
    const stale = await runDrc(path.join(repo, BOARD));
    expect(stale.violations.some((v) => v.type === 'track_dangling' || v.type === 'shorting_items')).toBe(true);
    // a real Freerouting session for the board with U1 moved and no copper
    routing.session = 'moved-routed.ses';
    const out = await dispatchTool(ctx, 'auto_route', {});
    expect(out).toMatch(/^cleared \d+ track\(s\) and via\(s\) routed earlier in this run, which moved parts had left dangling or shorting, and routed again without them\. routed with fake fake-1: .*unrouted 8 -> 0\./);
    const after = await runDrc(path.join(repo, BOARD));
    expect(after.unrouted ?? 0).toBe(0);
    expect(after.violations.filter((v) => /^(track_dangling|via_dangling|shorting_items|clearance)/.test(v.type))).toEqual([]);
    expect(ctx.filesTouched.has(BOARD)).toBe(true);
    // everything but the copper is the moved board, byte for byte
    const board = await readFile(path.join(repo, BOARD), 'utf8');
    expect(dropCopperAddedSince(board, start).text).toBe(dropCopperAddedSince(movedText, start).text);
  });

  it('a run that routed and then fails leaves the board as it started (AC-24.24)', async (t) => {
    if (!routing.python) return t.skip();
    const start = partlyRouted();
    const repo = await repoWith(start, true);
    let routed = '';
    const turns: Partial<Turn>[] = [
      {
        toolCalls: [
          { name: 'propose_change', args: { id: 'reroute', why: 'w', what_changes: '- route the rest', tasks: '- [ ] route' } },
          { name: 'validate_change', args: {} },
        ],
      },
      { toolCalls: [{ name: 'auto_route', args: {} }] },
      { toolCalls: [{ name: 'read_file', args: { path: BOARD, start_line: 1, end_line: 2 } }] },
    ];
    let i = 0;
    const provider: Provider = {
      name: 'scripted',
      async chat(messages: Msg[]): Promise<Turn> {
        if (!routed && JSON.stringify(messages).includes('routed with fake')) routed = await readFile(path.join(repo, BOARD), 'utf8');
        const t = turns[Math.min(i, turns.length - 1)]!;
        i++;
        return { text: t.text ?? null, toolCalls: (t.toolCalls ?? []).map((c, j) => ({ ...c, id: `call-${i}-${j}` })), usage: { inputTokens: 100, outputTokens: 10 } };
      },
    };
    const res = await runAgentLoop({ repoRoot: repo, request: 'route the rest', model: 'gpt-5', provider, maxTurns: 4, log: () => {} });
    expect(res.outcome).toBe('failure');
    expect(routed).not.toBe('');
    expect(sha(routed)).not.toBe(sha(start));
    expect(sha(await readFile(path.join(repo, BOARD), 'utf8'))).toBe(sha(start));
  });
});

describe('recordRouterRun (AC-24.25)', () => {
  it('appends a router event and a summary section, and never throws', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-routerrec-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'summary.md'), '# Run summary\n', 'utf8');
    await recordRouterRun(dir, {
      source: 'layout-draft',
      outcome: 'routed',
      engine: 'freerouting',
      version: '2.1.0',
      threads: 1,
      maxPasses: 20,
      dsnSha256: 'a'.repeat(64),
      sesSha256: 'b'.repeat(64),
      unroutedBefore: 9,
      unroutedAfter: 0,
    });
    const event = JSON.parse((await readFile(path.join(dir, 'transcript.jsonl'), 'utf8')).trim()) as { type: string; data: unknown };
    expect(event.type).toBe('router');
    expect(event.data).toMatchObject({ outcome: 'routed', version: '2.1.0', unroutedBefore: 9, unroutedAfter: 0 });
    expect(await readFile(path.join(dir, 'summary.md'), 'utf8')).toContain('## Router (layout-draft)\n\n- routed: freerouting 2.1.0, threads 1, passes 20, unrouted 9 -> 0');
    await expect(recordRouterRun('', { ...JSON.parse('{}'), outcome: 'failed' })).resolves.toBeUndefined();
  });
});
