import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeBoard, dsnHash } from '../src/routing-engine/route.js';
import { findKicadPython } from '../src/routing-engine/discovery.js';
import { exportDsn, importSes } from '../src/routing-engine/specctra.js';
import { routerEnv, runProcess } from '../src/routing-engine/process.js';
import { RouteError, RouterUnavailableError } from '../src/routing-engine/errors.js';
import type { KicadPython, RouterAdapter, RouterAvailability } from '../src/routing-engine/types.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';
import { seededKicadConfig } from './helpers.js';
import { runCheck } from '../src/commands/check.js';
import { mkdir, writeFile } from 'node:fs/promises';

/**
 * add-autoroute-stage design D2 to D4, AC-24.1 / 24.3 / 24.8 / 24.9: routeBoard
 * end to end against KiCad's real pcbnew and kicad-cli, with a fake router
 * adapter that hands back a recorded session, so no Java or router is needed.
 * Skipped when this machine has no KiCad Python with pcbnew.
 */
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
const BOARD = 'demo-board.kicad_pcb';

let python: KicadPython | null = null;
let seeded: { dir: string; cleanup: () => Promise<void> } | null = null;
const savedConfigHome = process.env.KICAD_CONFIG_HOME;

beforeAll(async () => {
  const found = await findKicadPython(routerEnv());
  if (!found.ok) return;
  python = found.python;
  // DRC finds every stock footprint library, as a configured KiCad does
  seeded = await seededKicadConfig((await footprintSearchDirs())[0]!);
  process.env.KICAD_CONFIG_HOME = seeded.dir;
}, 120_000);
afterAll(async () => {
  if (savedConfigHome === undefined) delete process.env.KICAD_CONFIG_HOME;
  else process.env.KICAD_CONFIG_HOME = savedConfigHome;
  await seeded?.cleanup();
});

/** A project directory holding `board` as demo-board.kicad_pcb beside the fixture's rule files. */
async function project(board = 'placed.kicad_pcb'): Promise<{ dir: string; pcb: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-route-'));
  await copyFile(path.join(FIX, board), path.join(dir, BOARD));
  await copyFile(path.join(FIX, 'placed.kicad_pro'), path.join(dir, 'demo-board.kicad_pro'));
  await copyFile(path.join(FIX, 'placed.kicad_dru'), path.join(dir, 'demo-board.kicad_dru'));
  return { dir, pcb: path.join(dir, BOARD), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** A router that "routes" by copying a recorded session, and remembers the DSN it was given. */
function fakeRouter(session: string | null, extra: Partial<{ exitCode: number; timedOut: boolean }> = {}): RouterAdapter & { dsn?: string } {
  const adapter: RouterAdapter & { dsn?: string } = {
    name: 'fake',
    discover: async () => ({ ok: true, version: 'fake-1' }),
    route: async (dsnPath, sesPath) => {
      adapter.dsn = await readFile(dsnPath, 'utf8');
      if (session) await copyFile(path.join(FIX, session), sesPath);
      return { version: 'fake-1', exitCode: extra.exitCode ?? 0, outputTail: extra.exitCode ? 'routing aborted: board too dense' : '', ...(extra.timedOut ? { timedOut: true } : {}) };
    },
  };
  return adapter;
}

const available = (): RouterAvailability => ({ ok: true, engine: 'fake', version: 'fake-1', python: python! });

describe('routeBoard against KiCad (design D2-D4)', () => {
  it('exports the DSN KiCad writes, with net classes as rules (task 3.3)', async (ctx) => {
    if (!python) return ctx.skip();
    const { dir, pcb, cleanup } = await project();
    try {
      const reply = await exportDsn(routerEnv(), python, pcb, path.join(dir, 'out.dsn'));
      expect(reply.fixed).toBe(0);
      const dsn = await readFile(path.join(dir, 'out.dsn'), 'utf8');
      const recorded = await readFile(path.join(FIX, 'placed.dsn'), 'utf8');
      expect(dsnHash(dsn)).toBe(dsnHash(recorded));
      expect(dsn).toMatch(/\(class Power GND VCC[\s\S]*?\(width 500\)\s*\(clearance 300\)/);
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('keeps the router off the thermal spokes a pour already makes (design D2)', async (ctx) => {
    if (!python) return ctx.skip();
    const keepouts = (dsn: string, layer: string): number => dsn.split(`(keepout "" (polygon ${layer} `).length - 1;
    const plain = await project();
    const poured = await project('poured.kicad_pcb');
    try {
      expect((await exportDsn(routerEnv(), python, plain.pcb, path.join(plain.dir, 'out.dsn'))).spokeKeepouts).toBe(0);
      const reply = await exportDsn(routerEnv(), python, poured.pcb, path.join(poured.dir, 'out.dsn'));
      // four GND pads under the F.Cu pour, each kept to the board's minimum of two spokes
      expect(reply.spokeKeepouts).toBe(8);
      const dsn = await readFile(path.join(poured.dir, 'out.dsn'), 'utf8');
      // the four edge strips on each layer, plus the spokes on the pour's layer only
      expect(keepouts(dsn, 'F.Cu')).toBe(4 + 8);
      expect(keepouts(dsn, 'B.Cu')).toBe(4);
      expect(await readFile(poured.pcb, 'utf8')).toBe(await readFile(path.join(FIX, 'poured.kicad_pcb'), 'utf8'));
    } finally {
      await plain.cleanup();
      await poured.cleanup();
    }
  }, 120_000);

  it('keeps the router out from under openings drawn in the solder mask (design D2)', async (ctx) => {
    if (!python) return ctx.skip();
    const keepouts = (dsn: string, layer: string): number => dsn.split(`(keepout "" (polygon ${layer} `).length - 1;
    const { dir, pcb, cleanup } = await project('masked.kicad_pcb');
    try {
      await exportDsn(routerEnv(), python, pcb, path.join(dir, 'out.dsn'));
      const dsn = await readFile(path.join(dir, 'out.dsn'), 'utf8');
      // "Bat+" in the bottom mask keeps tracks off B.Cu beneath it, and only there
      expect(keepouts(dsn, 'B.Cu')).toBe(4 + 1);
      expect(keepouts(dsn, 'F.Cu')).toBe(4);
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('routes a placed board, splices only new copper, and never writes the file (AC-24.1, AC-24.3, AC-24.9)', async (ctx) => {
    if (!python) return ctx.skip();
    const { pcb, cleanup } = await project();
    try {
      const before = await readFile(pcb, 'utf8');
      const router = fakeRouter('routed.ses');
      const r = await routeBoard(pcb, undefined, { adapter: router, availability: available() });
      expect(await readFile(pcb, 'utf8')).toBe(before);
      expect(r.outcome).toBe('routed');
      expect(r.unroutedBefore).toBeGreaterThan(0);
      expect(r.unroutedAfter).toBe(0);
      expect(r.report.ok).toBe(true);
      expect(r.added).toEqual({ segments: 24, arcs: 0, vias: 5 });
      expect(r.text.startsWith(before.slice(0, before.lastIndexOf(')')))).toBe(true);
      // Power-class nets (VCC code 4, GND code 2) carry 0.5 mm tracks
      const insert = r.text.slice(before.lastIndexOf(')'));
      for (const m of insert.matchAll(/\(width ([\d.]+)\)\n\t\t\(layer "[^"]+"\)\n\t\t\(net (\d+)\)/g)) {
        if (m[2] === '4' || m[2] === '2') expect(Number(m[1])).toBeGreaterThanOrEqual(0.5);
      }
      expect(r.identity).toMatchObject({ engine: 'fake', version: 'fake-1', threads: 1, maxPasses: 20 });
      expect(r.identity.dsnSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(r.identity.sesSha256).toMatch(/^[0-9a-f]{64}$/);
      // the DSN hash does not depend on where the scratch copy lived
      expect(r.identity.dsnSha256).toBe(dsnHash(router.dsn!));
      expect(r.fillsRefreshed).toBe(true);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('a partial session reports what is left', async (ctx) => {
    if (!python) return ctx.skip();
    const { pcb, cleanup } = await project();
    try {
      const r = await routeBoard(pcb, undefined, { adapter: fakeRouter('partial.ses'), availability: available() });
      expect(r.outcome).toBe('partial');
      expect(r.unroutedAfter).toBe(2);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('existing copper is exported fixed and kept as written (AC-24.4)', async (ctx) => {
    if (!python) return ctx.skip();
    const { pcb, cleanup } = await project('prerouted.kicad_pcb');
    try {
      const router = fakeRouter('routed.ses');
      const r = await routeBoard(pcb, undefined, { adapter: router, availability: available() });
      expect(router.dsn).toMatch(/\(wiring[\s\S]*\(net SIG_IN\)\(type fix\)/);
      expect(r.added.segments).toBe(22);
      expect(r.text.split('5e1f0000-0000-4000-8000-000000000001')).toHaveLength(2);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('a router failure or timeout writes nothing and says why (AC-24.8)', async (ctx) => {
    if (!python) return ctx.skip();
    const { pcb, cleanup } = await project();
    try {
      const before = await readFile(pcb, 'utf8');
      await expect(routeBoard(pcb, undefined, { adapter: fakeRouter(null, { timedOut: true }), availability: available(), config: { timeoutSec: 5 } })).rejects.toThrow(
        /router\.timeoutSec \(5 s\)/,
      );
      await expect(routeBoard(pcb, undefined, { adapter: fakeRouter(null, { exitCode: 1 }), availability: available() })).rejects.toThrow(
        /router failed \(exit 1, no session written\):\nrouting aborted/,
      );
      expect(await readFile(pcb, 'utf8')).toBe(before);
    } finally {
      await cleanup();
    }
  }, 180_000);
});

describe('restoring fixed copper after the session import (design D2)', () => {
  it('puts back duplicate and overlapping tracks, each as many times as the board had it (review #545, finding 6)', async (ctx) => {
    if (!python) return ctx.skip();
    const { dir, pcb, cleanup } = await project('prerouted.kicad_pcb');
    try {
      const text = await readFile(pcb, 'utf8');
      const seg = (width: string, uuid: string): string =>
        `\t(segment\n\t\t(start 111.17 108.96)\n\t\t(end 114.595 108.96)\n\t\t(width ${width})\n\t\t(layer "F.Cu")\n\t\t(net 3)\n\t\t(uuid "${uuid}")\n\t)\n`;
      const at = text.lastIndexOf(')');
      await writeFile(pcb, text.slice(0, at) + seg('0.25', '5e1f0000-0000-4000-8000-0000000000d1') + seg('0.4', '5e1f0000-0000-4000-8000-0000000000d2') + text.slice(at), 'utf8');
      const out = path.join(dir, 'imported.kicad_pcb');
      await importSes(routerEnv(), python, pcb, path.join(FIX, 'partial.ses'), out);
      const imported = await readFile(out, 'utf8');
      const copies = (width: string): number =>
        imported.split(/\(segment\b/).filter((b) => /\(start 111\.17 108\.96\)\s*\(end 114\.595 108\.96\)/.test(b) && b.includes(`(width ${width})`)).length;
      expect(copies('0.25')).toBe(2);
      expect(copies('0.4')).toBe(1);
    } finally {
      await cleanup();
    }
  }, 120_000);
});

describe('routeBoard without a router', () => {
  it('raises RouterUnavailableError before exporting anything', async () => {
    const router = fakeRouter('routed.ses');
    const err = await routeBoard('/nonexistent/board.kicad_pcb', '(kicad_pcb)', {
      adapter: router,
      availability: { ok: false, engine: 'freerouting', missing: [{ what: 'java', why: 'no Java runtime was found', hint: 'install Java' }] },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouterUnavailableError);
    expect(err).toBeInstanceOf(RouteError);
    expect(router.dsn).toBeUndefined();
  });
});

describe('runProcess timeout (AC-24.8)', () => {
  it('kills a program that runs past its limit', async () => {
    if (process.platform === 'win32') return;
    const t0 = Date.now();
    const r = await runProcess('sleep', ['30'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});

describe('check on an unrouted board (AC-24.27)', () => {
  it('reports the unrouted count and leaves the board alone', async () => {
    const { dir, pcb, cleanup } = await project();
    try {
      await mkdir(path.join(dir, '.copperhead'), { recursive: true });
      await writeFile(path.join(dir, '.copperhead', 'config.json'), JSON.stringify({ board: BOARD }), 'utf8');
      const before = await readFile(pcb, 'utf8');
      const lines: string[] = [];
      const res = await runCheck(dir, (l) => lines.push(l));
      expect(res.drc).toMatchObject({ ok: true });
      expect(res.drc!.unrouted).toBeGreaterThan(0);
      expect(lines.some((l) => /^DRC ✓ \(\d+ unrouted\)$/.test(l))).toBe(true);
      expect(await readFile(pcb, 'utf8')).toBe(before);
    } finally {
      await cleanup();
    }
  }, 120_000);
});

/**
 * Task 3.6, AC-24.1 / AC-24.18 with a real router: opt-in (COPPERHEAD_TEST_ROUTER=1),
 * like the live provider tests, since it needs Java and a Freerouting jar
 * (COPPERHEAD_FREEROUTING_JAR, JAVA_HOME).
 */
describe.skipIf(!process.env.COPPERHEAD_TEST_ROUTER)('routeBoard with the real router (live)', () => {
  it('fully routes the placed fixture, Power nets at 0.5 mm, footprints untouched', async () => {
    const { discoverRouter } = await import('../src/routing-engine/discovery.js');
    const availability = await discoverRouter({});
    expect(availability.ok, JSON.stringify(availability)).toBe(true);
    const { pcb, cleanup } = await project();
    try {
      const before = await readFile(pcb, 'utf8');
      const r = await routeBoard(pcb, undefined, { availability });
      expect(r.outcome).toBe('routed');
      expect(r.unroutedAfter).toBe(0);
      expect(r.report.ok).toBe(true);
      expect(r.identity).toMatchObject({ engine: 'freerouting', threads: 1, maxPasses: 20 });
      expect(r.identity.version).toMatch(/^\d+\.\d+/);
      // only an insert before the closing paren: every footprint byte as it was
      expect(r.text.startsWith(before.slice(0, before.lastIndexOf(')')))).toBe(true);
      // AC-24.18: VCC (code 4) and GND (code 2) are in the 0.5 mm Power class
      const insert = r.text.slice(before.lastIndexOf(')'));
      const power = [...insert.matchAll(/\(width ([\d.]+)\)\n\t\t\(layer "[^"]+"\)\n\t\t\(net (\d+)\)/g)].filter((m) => m[2] === '4' || m[2] === '2');
      expect(power.length).toBeGreaterThan(0);
      for (const m of power) expect(Number(m[1])).toBeGreaterThanOrEqual(0.5);
      // single-threaded runs are reproducible (task 1.3)
      const again = await routeBoard(pcb, undefined, { availability });
      expect(again.identity.sesSha256).toBe(r.identity.sesSha256);
      expect(again.text).toBe(r.text);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('keeps copper routed before it, which the router leaves out of its session (AC-24.4)', async () => {
    const { discoverRouter } = await import('../src/routing-engine/discovery.js');
    const availability = await discoverRouter({});
    expect(availability.ok).toBe(true);
    const { pcb, cleanup } = await project('prerouted.kicad_pcb');
    try {
      const before = await readFile(pcb, 'utf8');
      const r = await routeBoard(pcb, undefined, { availability });
      expect(r.outcome).toBe('routed');
      expect(r.introduced).toEqual([]);
      // the hand-routed SIG_IN segments are still there, byte for byte, with new copper only after them
      expect(r.text.startsWith(before.slice(0, before.lastIndexOf(')')))).toBe(true);
      // routing it again finds nothing to add
      const again = await routeBoard(pcb, r.text, { availability });
      expect(again.added).toEqual({ segments: 0, arcs: 0, vias: 0 });
      expect(again.text).toBe(r.text);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it.skipIf(process.platform !== 'darwin')('routes the same with all network denied (AC-24.2)', async () => {
    const { discoverRouter } = await import('../src/routing-engine/discovery.js');
    const availability = await discoverRouter({});
    expect(availability.ok).toBe(true);
    const { pcb, cleanup } = await project();
    try {
      const open = await routeBoard(pcb, undefined, { availability });
      // every program the engine starts (KiCad's Python, Java) runs in a sandbox with no network
      const offline: typeof runProcess = (file, args, opts) => runProcess('sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', file, ...args], opts);
      const sealed = await routeBoard(pcb, undefined, { availability, env: { run: offline } });
      expect(sealed.outcome).toBe('routed');
      expect(sealed.text).toBe(open.text);
    } finally {
      await cleanup();
    }
  }, 300_000);
});
