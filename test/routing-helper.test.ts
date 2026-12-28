// The Specctra helper (src/routing-engine/specctra-helper.py) runs under
// KiCad's own Python, out of reach of tsc and of the engine's TypeScript
// tests. This harness runs every subcommand directly against the routing
// fixtures (review #545). Without KiCad's Python it says so and skips the
// subcommands; the syntax and usage checks run everywhere.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { findKicadPython } from '../src/routing-engine/discovery.js';
import { routerEnv } from '../src/routing-engine/process.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'src', 'routing-engine', 'specctra-helper.py');
const FIX = path.join(ROOT, 'test', 'fixtures', 'route');
const source = readFileSync(HELPER, 'utf8');

let python: string | null = null;
const dirs: string[] = [];
beforeAll(async () => {
  const found = await findKicadPython(routerEnv());
  if (found.ok) python = found.python.path;
  else console.warn(`routing-helper tests: KiCad's Python with pcbnew was not found, so the helper's subcommands are skipped (${found.missing.why})`);
}, 120_000);
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

/** A scratch directory holding `board` as b.kicad_pcb beside the fixture's rule files. */
async function scratch(board = 'placed.kicad_pcb'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-helper-'));
  dirs.push(dir);
  await copyFile(path.join(FIX, board), path.join(dir, 'b.kicad_pcb'));
  await copyFile(path.join(FIX, 'placed.kicad_pro'), path.join(dir, 'b.kicad_pro'));
  await copyFile(path.join(FIX, 'placed.kicad_dru'), path.join(dir, 'b.kicad_dru'));
  return dir;
}

/** Run the helper; its reply is the last JSON line it printed. */
async function helper(...args: string[]): Promise<{ exitCode: number; reply: Record<string, unknown> }> {
  const res = await execa(python!, ['-I', HELPER, ...args], { reject: false, timeout: 300_000 });
  const line = res.stdout.split('\n').filter((l) => l.startsWith('{')).pop() ?? '{}';
  return { exitCode: res.exitCode ?? -1, reply: JSON.parse(line) as Record<string, unknown> };
}

describe('the Specctra helper, everywhere', () => {
  it('documents every subcommand it dispatches', () => {
    const dispatched = [...source.matchAll(/if cmd == "([a-z-]+)"/g)].map((m) => m[1]!).sort();
    const doc = source.slice(0, source.indexOf('"""', 3));
    const documented = [...doc.matchAll(/specctra-helper\.py ([a-z-]+)/g)].map((m) => m[1]!).sort();
    expect(documented).toEqual(dispatched);
  });

  it('compiles', async (ctx) => {
    const res = await execa('python3', ['-c', `import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())`, HELPER], { reject: false });
    if (res.failed && /ENOENT/.test(String(res.stderr) + String((res as { code?: string }).code))) return ctx.skip();
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('reads and writes the DSN as UTF-8, whatever the locale (review #545, finding 3)', () => {
    const opens = [...source.matchAll(/open\(([^)]*)\)/g)].map((m) => m[1]!);
    expect(opens.length).toBeGreaterThan(0);
    for (const args of opens) expect(args).toContain('encoding="utf-8"');
  });
});

/** Python for KiCad's own interpreter: puts one item on Edge.Cuts of the board in argv[1], of the kind in argv[2]. */
const ADD_EDGE_CUTS_ITEM = `
import sys
import pcbnew

mm = pcbnew.FromMM
board = pcbnew.LoadBoard(sys.argv[1])
if sys.argv[2] == "text":
    item = pcbnew.PCB_TEXT(board)
    item.SetText("CUT HERE")
    item.SetLayer(pcbnew.Edge_Cuts)
    item.SetPosition(pcbnew.VECTOR2I(mm(115), mm(118)))
elif sys.argv[2] == "text box":
    item = pcbnew.PCB_TEXTBOX(board)
    item.SetText("CUT HERE")
    item.SetLayer(pcbnew.Edge_Cuts)
    item.SetPosition(pcbnew.VECTOR2I(mm(110), mm(116)))
    item.SetEnd(pcbnew.VECTOR2I(mm(120), mm(118)))
else:
    item = pcbnew.PCB_DIM_ALIGNED(board)
    item.SetLayer(pcbnew.Edge_Cuts)
    item.SetStart(pcbnew.VECTOR2I(mm(100), mm(98)))
    item.SetEnd(pcbnew.VECTOR2I(mm(130), mm(98)))
    item.SetHeight(mm(-2))
board.Add(item)
pcbnew.SaveBoard(sys.argv[1], board, True)
`;

/** Put an item of `kind` on Edge.Cuts of `board`, in place. */
async function addEdgeCutsItem(board: string, kind: 'text' | 'text box' | 'dimension'): Promise<void> {
  const res = await execa(python!, ['-I', '-c', ADD_EDGE_CUTS_ITEM, board, kind], { reject: false, timeout: 120_000 });
  expect(res.exitCode, res.stderr).toBe(0);
}

describe('the Specctra helper under KiCad', { timeout: 300_000 }, () => {
  it('version names pcbnew', async (ctx) => {
    if (!python) return ctx.skip();
    const { exitCode, reply } = await helper('version');
    expect(exitCode).toBe(0);
    expect(reply).toMatchObject({ ok: true, version: expect.stringMatching(/^\d+\.\d+/) });
  });

  it('export writes a DSN and reports what it added', async (ctx) => {
    if (!python) return ctx.skip();
    const dir = await scratch('planes.kicad_pcb');
    const { exitCode, reply } = await helper('export', path.join(dir, 'b.kicad_pcb'), path.join(dir, 'b.dsn'));
    expect(exitCode).toBe(0);
    expect(reply).toMatchObject({ ok: true, plane_costs: ['In1.Cu'], pad_clearance_nets: 1, locked: 0 });
    expect(await readFile(path.join(dir, 'b.dsn'), 'utf8')).toMatch(/^\(pcb /);
  });

  it('import, then tidy, keep the board loadable', async (ctx) => {
    if (!python) return ctx.skip();
    const dir = await scratch();
    const imported = path.join(dir, 'imported.kicad_pcb');
    let r = await helper('import', path.join(dir, 'b.kicad_pcb'), path.join(FIX, 'routed.ses'), imported);
    expect(r.exitCode).toBe(0);
    expect(r.reply).toMatchObject({ ok: true, points: 0 });
    expect(existsSync(imported)).toBe(true);
    r = await helper('tidy', imported, path.join(dir, 'b.kicad_pcb'), imported);
    expect(r.exitCode).toBe(0);
    expect(r.reply).toMatchObject({ ok: true, removed: expect.any(Number) });
  });

  it('stitch, clear-spokes and ground each answer on a poured board', async (ctx) => {
    if (!python) return ctx.skip();
    const dir = await scratch('grounded.kicad_pcb');
    const board = path.join(dir, 'b.kicad_pcb');
    let r = await helper('stitch', board, board, 'zone:GND');
    expect(r.exitCode).toBe(0);
    expect(r.reply).toMatchObject({ ok: true, stitched: expect.any(Number), unstitched: expect.any(Number) });
    r = await helper('clear-spokes', board, board, board, 'U1:4:F.Cu');
    expect(r.exitCode).toBe(0);
    expect(r.reply).toMatchObject({ ok: true, removed: 0 });
    r = await helper('ground', board, path.join(dir, 'g.kicad_pcb'), 'auto', 'grid');
    expect(r.exitCode).toBe(0);
    expect(r.reply).toMatchObject({ ok: true, island_vias: 0 });
    expect(Number(r.reply.ground_vias)).toBeGreaterThan(0);
  });

  // KiCad lets text, text boxes and dimensions sit on Edge.Cuts. The strips that
  // keep tracks off the board edge were made from every drawing there with
  // GetShape(), which text and dimensions do not have: the export died with an
  // AttributeError and no reply
  for (const [what, kind, strips] of [
    ['a text', 'text', 4],
    ['a dimension', 'dimension', 4],
    ['a text box, which has an outline of its own', 'text box', 8],
  ] as const) {
    it(`export keeps the outline strips of a board with ${what} on Edge.Cuts`, async (ctx) => {
      if (!python) return ctx.skip();
      const dir = await scratch();
      const board = path.join(dir, 'b.kicad_pcb');
      await addEdgeCutsItem(board, kind);
      const { exitCode, reply } = await helper('export', board, path.join(dir, 'b.dsn'));
      expect(exitCode).toBe(0);
      expect(reply).toMatchObject({ ok: true, edge_keepouts: strips });
    });
  }

  it('refuses bad arguments and an unknown layer name, with exit 2 and a reason (review #545, finding 7)', async (ctx) => {
    if (!python) return ctx.skip();
    let r = await helper('no-such-command');
    expect(r.exitCode).toBe(2);
    expect(r.reply).toMatchObject({ ok: false, error: expect.stringContaining('bad arguments') });
    const dir = await scratch('grounded.kicad_pcb');
    const board = path.join(dir, 'b.kicad_pcb');
    r = await helper('clear-spokes', board, board, board, 'U1:4:Power Plane');
    expect(r.exitCode).toBe(2);
    expect(r.reply).toMatchObject({ ok: false, error: "unknown layer 'Power Plane'" });
  });
});
