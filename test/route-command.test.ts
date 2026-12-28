import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KicadPython, RouterAdapter, RouterAvailability } from '../src/routing-engine/types.js';
import type { RouteCommandResult } from '../src/commands/route.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';
import { seededKicadConfig } from './helpers.js';

/**
 * `copperhead route` (copperbench add-router-track task 1.1): LLM-free routing
 * from the command line, writing only with --write and only a clean route that
 * made progress. The engine is real; the router is a fake that hands back a
 * recorded session.
 */
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
const BOARD = 'demo-board.kicad_pcb';

const routing = vi.hoisted(() => ({
  available: true,
  session: 'routed.ses',
  python: null as KicadPython | null,
  during: null as (() => Promise<void>) | null,
  stale: null as string | null,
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
      : { ok: false, engine: 'freerouting', missing: [{ what: 'java', why: 'no Java runtime was found', hint: 'install a Java runtime' }] };
  return {
    ...real,
    discoverRouter: async () => available(),
    // routing.stale: the engine could not refill the pours (an older kicad-cli), which CI's KiCad never hits
    routeBoard: async (...a: Parameters<typeof real.routeBoard>) => {
      const routed = await real.routeBoard(a[0], a[1], { ...a[2], adapter: fake, availability: available() });
      const r = routing.alter ? routing.alter(routed, a[1]!) : routed;
      return routing.stale ? { ...r, fillsRefreshed: false, fillsNotRefreshed: routing.stale } : r;
    },
  };
});

const { runRoute, formatRoute, exitPathOf, exitCodeOf } = await import('../src/commands/route.js');
const { findKicadPython } = await import('../src/routing-engine/discovery.js');
const { routerEnv } = await import('../src/routing-engine/process.js');

let seeded: { dir: string; cleanup: () => Promise<void> } | null = null;
const saved = process.env.KICAD_CONFIG_HOME;
const dirs: string[] = [];
beforeAll(async () => {
  const found = await findKicadPython(routerEnv());
  routing.python = found.ok ? found.python : null;
  seeded = await seededKicadConfig((await footprintSearchDirs())[0]!);
  process.env.KICAD_CONFIG_HOME = seeded.dir;
}, 120_000);
afterAll(async () => {
  if (saved === undefined) delete process.env.KICAD_CONFIG_HOME;
  else process.env.KICAD_CONFIG_HOME = saved;
  await seeded?.cleanup();
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});
beforeEach(() => {
  routing.available = true;
  routing.session = 'routed.ses';
  routing.during = null;
  routing.stale = null;
  routing.alter = null;
});

async function repo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-route-cmd-'));
  dirs.push(dir);
  await writeFile(path.join(dir, BOARD), readFileSync(path.join(FIX, 'placed.kicad_pcb'), 'utf8'), 'utf8');
  await copyFile(path.join(FIX, 'placed.kicad_pro'), path.join(dir, 'demo-board.kicad_pro'));
  await copyFile(path.join(FIX, 'placed.kicad_dru'), path.join(dir, 'demo-board.kicad_dru'));
  await mkdir(path.join(dir, '.copperhead'));
  await writeFile(path.join(dir, '.copperhead', 'config.json'), JSON.stringify({ board: BOARD }), 'utf8');
  return dir;
}

describe('copperhead route', { timeout: 300_000 }, () => {
  it('reports the route without writing unless --write is given', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const dir = await repo();
    const before = await readFile(path.join(dir, BOARD), 'utf8');
    const r = await runRoute(dir);
    expect(r).toMatchObject({ ok: true, outcome: 'routed', written: false, board: BOARD, unroutedAfter: 0, introduced: [], added: { segments: 24, arcs: 0, vias: 5 } });
    expect(r.unroutedBefore).toBeGreaterThan(0);
    expect(r.router).toMatchObject({ engine: 'fake', version: 'fake-1', threads: 1, maxPasses: 20 });
    expect(r.router!.dsnSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(before);
    expect(formatRoute(r)).toContain('board not written (pass --write to write it)');
  });

  it('leaves its evidence in a run transcript: run-start, router, run-end', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const dir = await repo();
    await runRoute(dir, { write: true });
    const { readdir } = await import('node:fs/promises');
    const runs = await readdir(path.join(dir, '.copperhead', 'runs'));
    expect(runs).toHaveLength(1);
    const events = (await readFile(path.join(dir, '.copperhead', 'runs', runs[0]!, 'transcript.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    expect(events.map((e) => e.type)).toEqual(['run-start', 'router', 'run-end']);
    expect(events[1]!.data).toMatchObject({ source: 'route', outcome: 'routed', engine: 'fake', version: 'fake-1', unroutedAfter: 0 });
    expect(events[2]!.data).toMatchObject({ exitPath: 'done', written: true, introduced: [] });
  });

  it('--write writes a clean route', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const dir = await repo();
    const before = await readFile(path.join(dir, BOARD), 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r.written).toBe(true);
    const after = await readFile(path.join(dir, BOARD), 'utf8');
    expect(after.startsWith(before.slice(0, before.lastIndexOf(')')))).toBe(true);
    expect(after).not.toBe(before);
  });

  it('pours that could not be refilled are carried in the result, the JSON and a warning line (review #545, finding 2)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    routing.stale = 'kicad-cli 8 has no --refill-zones';
    const r = await runRoute(await repo());
    expect(r).toMatchObject({ fillsRefreshed: false, fillsNotRefreshed: 'kicad-cli 8 has no --refill-zones' });
    expect(formatRoute(r)).toContain('warning: the pours could not be refilled around the route (kicad-cli 8 has no --refill-zones)');
    // the line is absent when they were refilled
    routing.stale = null;
    const fresh = await runRoute(await repo());
    expect(fresh.fillsNotRefreshed).toBeUndefined();
    expect(formatRoute(fresh)).not.toContain('could not be refilled');
  });

  it('a partial route is reported with what is left, and written only when it made progress', async (ctx) => {
    if (!routing.python) return ctx.skip();
    routing.session = 'partial.ses';
    const dir = await repo();
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: false, outcome: 'partial', written: true, unroutedAfter: 2 });
    expect(r.unroutedConnections).toContain('SIG_IN: J1.3 to R1.1');
  });

  it('--write writes a board whose pours only connect it once refilled (/ship finding 1)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    // the engine, on refilled pours, counts nothing unrouted before or after; the refilled board differs from the file
    routing.alter = (r) => ({ ...r, unroutedBefore: 0, unroutedAfter: 0, outcome: 'routed' });
    const dir = await repo();
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: true, outcome: 'routed', written: true, unroutedBefore: 0, unroutedAfter: 0 });
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(r.routedText);
    expect(formatRoute(r)).toContain(`wrote ${BOARD}`);
  });

  it('does not rewrite a board that is already routed, and says so (/ship finding 1)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    routing.alter = (r, before) => ({ ...r, text: before, unroutedBefore: 0, unroutedAfter: 0, outcome: 'routed', added: { segments: 0, arcs: 0, vias: 0 } });
    const dir = await repo();
    const start = await readFile(path.join(dir, BOARD), 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: true, outcome: 'routed', written: false });
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(start);
    expect(formatRoute(r)).toContain('board not written (nothing to route: the board is already routed)');
  });

  it('a route that leaves more unrouted than before is not offered for --write (/ship finding 9)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    routing.session = 'partial.ses';
    routing.alter = (r) => ({ ...r, unroutedBefore: 1 });
    const dir = await repo();
    const r = await runRoute(dir, {});
    expect(r).toMatchObject({ written: false, unroutedBefore: 1, unroutedAfter: 2 });
    expect(formatRoute(r)).toContain('board not written (the route leaves more connections unrouted than before: 1 -> 2)');
    expect(formatRoute(r)).not.toContain('pass --write');
  });

  it('names a repair that failed and was dropped (/ship finding 3)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    routing.alter = (r) => ({ ...r, repairsSkipped: ['ground vias: the ground stitching failed: Segmentation fault'] });
    const dir = await repo();
    const r = await runRoute(dir, {});
    expect(r.repairsSkipped).toEqual(['ground vias: the ground stitching failed: Segmentation fault']);
    expect(formatRoute(r)).toContain('warning: a repair after the route failed and was dropped (ground vias: the ground stitching failed: Segmentation fault)');
  });

  it('no router: outcome unavailable, nothing written, what to install named', async () => {
    routing.available = false;
    const dir = await repo();
    const before = await readFile(path.join(dir, BOARD), 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: false, outcome: 'unavailable', written: false, missing: [{ what: 'java' }] });
    expect(formatRoute(r)).toBe('not routed (unavailable): router unavailable: java: no Java runtime was found. install a Java runtime');
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(before);
  });

  it('--write runs the schematic\'s ERC and reports it, without letting its findings block the write (Codex, #545)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const dir = await repo();
    // a schematic with a finding of its own: routing never changes it
    await writeFile(path.join(dir, 'demo.kicad_sch'), readFileSync(path.join(FIX, '..', 'open-key', 'hardware', 'open-key.kicad_sch'), 'utf8'), 'utf8');
    await writeFile(path.join(dir, '.copperhead', 'config.json'), JSON.stringify({ board: BOARD, schematic: 'demo.kicad_sch' }), 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ outcome: 'routed', written: true });
    expect(r.erc).toMatchObject({ ok: expect.any(Boolean), findings: expect.any(Number) });
    expect(r.erc!.error).toBeUndefined();
    expect(formatRoute(r)).toMatch(r.erc!.ok ? /the schematic passes ERC/ : /warning: the schematic has \d+ ERC finding\(s\) .*do not block the write/);
    // reported only with --write, and in the run's transcript
    expect((await runRoute(dir)).erc).toBeUndefined();
    const { readdir } = await import('node:fs/promises');
    const runs = (await readdir(path.join(dir, '.copperhead', 'runs'))).sort();
    const events = (await readFile(path.join(dir, '.copperhead', 'runs', runs[0]!, 'transcript.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    expect(events.at(-1)!.data.erc).toEqual(r.erc);
  });

  it('without a schematic configured, --write reports erc as null', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const r = await runRoute(await repo(), { write: true });
    expect(r.erc).toBeNull();
  });

  it('a constraint registry that will not parse blocks the route, rather than counting as no constraints (review #545, finding 5)', async () => {
    const dir = await repo();
    const before = await readFile(path.join(dir, BOARD), 'utf8');
    await writeFile(path.join(dir, '.copperhead', 'constraints.json'), '{\n<<<<<<< HEAD\n}', 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: false, outcome: 'blocked', written: false });
    expect(r.error).toContain(path.join('.copperhead', 'constraints.json'));
    expect(exitPathOf(r)).toBe('route-blocked');
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(before);
  });

  it('a board with layout constraints and no project file is blocked: it has no net class to carry them (review #545, finding 5)', async () => {
    const dir = await repo();
    await rm(path.join(dir, 'demo-board.kicad_pro'));
    await writeFile(path.join(dir, '.copperhead', 'constraints.json'), JSON.stringify({ 'vcc-width': { kind: 'track-width', nets: ['VCC'], min: 0.5 } }), 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: false, outcome: 'blocked', written: false });
    expect(r.error).toContain('vcc-width: net VCC is in net class Default, whose track width is not set; it must be at least 0.5 mm');
  });

  it('does not overwrite a board saved while it was being routed (review #545, finding 7)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const dir = await repo();
    const edited = (await readFile(path.join(dir, BOARD), 'utf8')) + '\n';
    routing.during = () => writeFile(path.join(dir, BOARD), edited, 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ outcome: 'routed', written: false, ok: false });
    expect(r.error).toContain('changed on disk while it was being routed');
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(edited);
    // a refused write is not a success: exit 1, and the reason is said (review #545, finding 1)
    expect(exitCodeOf(r)).toBe(1);
    expect(exitPathOf(r)).not.toBe('done');
    expect(formatRoute(r)).toContain('board not written: demo-board.kicad_pcb changed on disk while it was being routed');
    const { readdir } = await import('node:fs/promises');
    const runDir = path.join(dir, '.copperhead', 'runs', (await readdir(path.join(dir, '.copperhead', 'runs')))[0]!);
    const events = (await readFile(path.join(runDir, 'transcript.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    expect(events.at(-1)!.data.error).toContain('changed on disk');
    // the board as it was before routing is kept with the run (review #545, finding 11)
    expect(existsSync(path.join(runDir, 'before.kicad_pcb'))).toBe(true);
  });

  it('a board KiCad cannot check fails the route as a router error, with a run-end, instead of throwing (review #545, finding 3)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const dir = await repo();
    const broken = (await readFile(path.join(dir, BOARD), 'utf8')).replace(/\(footprint /, '(footprint (');
    await writeFile(path.join(dir, BOARD), broken, 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: false, outcome: 'failed', written: false });
    expect(r.error).toMatch(/^KiCad could not check the board before routing: /);
    expect(exitPathOf(r)).toBe('router-error');
    const { readdir } = await import('node:fs/promises');
    const runs = await readdir(path.join(dir, '.copperhead', 'runs'));
    const events = (await readFile(path.join(dir, '.copperhead', 'runs', runs[0]!, 'transcript.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string });
    expect(events.at(-1)!.type).toBe('run-end');
    expect(await readFile(path.join(dir, BOARD), 'utf8')).toBe(broken);
  });

  it('no board configured fails plainly', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-route-cmd-'));
    dirs.push(dir);
    expect(await runRoute(dir)).toMatchObject({ ok: false, outcome: 'failed', error: 'no board configured in .copperhead/config.json' });
  });
});

describe('copperhead route exit codes (review #545, finding 12)', () => {
  const result = (over: Partial<RouteCommandResult>): RouteCommandResult => ({
    ok: false, outcome: 'partial', written: false, board: BOARD, unroutedBefore: 3, unroutedAfter: 1, unroutedConnections: [], introduced: [], wallClockMs: 0, ...over,
  } as RouteCommandResult);

  it('0 only for a full route that adds no finding, 2 when no router can run, 1 otherwise', () => {
    expect(exitCodeOf(result({ ok: true, outcome: 'routed', unroutedAfter: 0 }))).toBe(0);
    expect(exitCodeOf(result({ outcome: 'unavailable' }))).toBe(2);
    expect(exitCodeOf(result({ outcome: 'partial' }))).toBe(1);
    expect(exitCodeOf(result({ outcome: 'routed', unroutedAfter: 0, introduced: ['clearance (1 vs 0)'] }))).toBe(1);
    expect(exitCodeOf(result({ outcome: 'blocked' }))).toBe(1);
    expect(exitCodeOf(result({ outcome: 'failed' }))).toBe(1);
  });

  it('the CLI exits 2, with JSON, when no router is configured', async () => {
    const dir = await repo();
    const { execa } = await import('execa');
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const env = { ...process.env, NO_COLOR: '1', COPPERHEAD_FREEROUTING_JAR: path.join(dir, 'no-such-freerouting.jar') };
    const res = await execa('npx', ['tsx', 'src/cli.ts', '--repo', dir, '--json', 'route'], { cwd: root, reject: false, env });
    expect(res.exitCode).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, outcome: 'unavailable', written: false });
  }, 120_000);
});
