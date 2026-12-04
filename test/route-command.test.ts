import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KicadPython, RouterAdapter, RouterAvailability } from '../src/routing-engine/types.js';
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

const routing = vi.hoisted(() => ({ available: true, session: 'routed.ses', python: null as KicadPython | null }));
vi.mock('../src/routing-engine/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/routing-engine/index.js')>();
  const fake: RouterAdapter = {
    name: 'fake',
    discover: async () => ({ ok: true, version: 'fake-1' }),
    route: async (_dsn, ses) => {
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
    routeBoard: (...a: Parameters<typeof real.routeBoard>) => real.routeBoard(a[0], a[1], { ...a[2], adapter: fake, availability: available() }),
  };
});

const { runRoute, formatRoute } = await import('../src/commands/route.js');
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
  it('reports the route without writing unless --write is given', async () => {
    if (!routing.python) return;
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

  it('leaves its evidence in a run transcript: run-start, router, run-end', async () => {
    if (!routing.python) return;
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

  it('--write writes a clean route', async () => {
    if (!routing.python) return;
    const dir = await repo();
    const before = await readFile(path.join(dir, BOARD), 'utf8');
    const r = await runRoute(dir, { write: true });
    expect(r.written).toBe(true);
    const after = await readFile(path.join(dir, BOARD), 'utf8');
    expect(after.startsWith(before.slice(0, before.lastIndexOf(')')))).toBe(true);
    expect(after).not.toBe(before);
  });

  it('a partial route is reported with what is left, and written only when it made progress', async () => {
    if (!routing.python) return;
    routing.session = 'partial.ses';
    const dir = await repo();
    const r = await runRoute(dir, { write: true });
    expect(r).toMatchObject({ ok: false, outcome: 'partial', written: true, unroutedAfter: 2 });
    expect(r.unroutedConnections).toContain('SIG_IN: J1.3 to R1.1');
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

  it('no board configured fails plainly', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-route-cmd-'));
    dirs.push(dir);
    expect(await runRoute(dir)).toMatchObject({ ok: false, outcome: 'failed', error: 'no board configured in .copperhead/config.json' });
  });
});
