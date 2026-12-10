import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KicadPython, RouterAdapter } from '../src/routing-engine/types.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';
import { seededKicadConfig } from './helpers.js';

/**
 * add-autoroute-stage design D3, AC-24.5: a splice that loses copper is caught
 * by reading the result back through KiCad and comparing it with the routed
 * copy. The splice is wrapped to drop the last item it inserts.
 */
vi.mock('../src/routing-engine/splice.js', async (orig) => {
  const real = await orig<typeof import('../src/routing-engine/splice.js')>();
  return {
    ...real,
    spliceRoutedCopper: (original: string, imported: string) => {
      const r = real.spliceRoutedCopper(original, imported);
      const last = r.text.lastIndexOf('\t(segment');
      const end = r.text.indexOf('\t)\n', last) + 3;
      return { ...r, text: r.text.slice(0, last) + r.text.slice(end) };
    },
  };
});

const { routeBoard } = await import('../src/routing-engine/route.js');
const { findKicadPython } = await import('../src/routing-engine/discovery.js');
const { routerEnv } = await import('../src/routing-engine/process.js');

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
let python: KicadPython | null = null;
let seeded: { dir: string; cleanup: () => Promise<void> } | null = null;
const saved = process.env.KICAD_CONFIG_HOME;

beforeAll(async () => {
  const found = await findKicadPython(routerEnv());
  if (!found.ok) return;
  python = found.python;
  seeded = await seededKicadConfig((await footprintSearchDirs())[0]!);
  process.env.KICAD_CONFIG_HOME = seeded.dir;
}, 120_000);
afterAll(async () => {
  if (saved === undefined) delete process.env.KICAD_CONFIG_HOME;
  else process.env.KICAD_CONFIG_HOME = saved;
  await seeded?.cleanup();
});

describe('read-back check (AC-24.5)', () => {
  it('a splice that drops a track fails, naming the difference, and returns no text', async (ctx) => {
    if (!python) return ctx.skip();
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-readback-'));
    try {
      await copyFile(path.join(FIX, 'placed.kicad_pcb'), path.join(dir, 'b.kicad_pcb'));
      await copyFile(path.join(FIX, 'placed.kicad_pro'), path.join(dir, 'b.kicad_pro'));
      await copyFile(path.join(FIX, 'placed.kicad_dru'), path.join(dir, 'b.kicad_dru'));
      const before = await readFile(path.join(dir, 'b.kicad_pcb'), 'utf8');
      const adapter: RouterAdapter = {
        name: 'fake',
        discover: async () => ({ ok: true, version: 'fake-1' }),
        route: async (_dsn, ses) => {
          await copyFile(path.join(FIX, 'routed.ses'), ses);
          return { version: 'fake-1', exitCode: 0, outputTail: '' };
        },
      };
      const err = await routeBoard(path.join(dir, 'b.kicad_pcb'), undefined, {
        adapter,
        availability: { ok: true, engine: 'fake', version: 'fake-1', python },
      }).catch((e: unknown) => e as Error);
      expect((err as Error).name).toBe('RouteError');
      expect((err as Error).message).toMatch(/^KiCad reads the spliced board differently from the routed copy \(.*unconnected items \(1 vs 0\).*\); nothing was written$/);
      expect(await readFile(path.join(dir, 'b.kicad_pcb'), 'utf8')).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
