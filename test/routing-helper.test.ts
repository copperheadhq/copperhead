// The Specctra helper (src/routing-engine/specctra-helper.py) runs under
// KiCad's own Python, out of reach of tsc and of the engine's TypeScript
// tests. This harness runs every subcommand directly against the routing
// fixtures (review #545). Without KiCad's Python it says so and skips the
// subcommands; the syntax and usage checks run everywhere.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

/** Give pad `number` of `ref` 0.6 mm of clearance of its own, by editing the board's text. */
async function askClearance(board: string, ref: string, number: string): Promise<void> {
  const text = await readFile(board, 'utf8');
  const pad = new RegExp(`(\\(property "Reference" "${ref}"[\\s\\S]*?\\(pad "${number}"[\\s\\S]*?\\(net [^)]*\\))`);
  const edited = text.replace(pad, '$1\n\t\t\t(clearance 0.6)');
  expect(edited, `pad ${number} of ${ref} not found in the fixture`).not.toBe(text);
  await writeFile(board, edited);
}

/** The `(class ...)` block of a DSN that lists `net`, from the class's name to the next class. */
const classOf = (dsn: string, net: string): string =>
  dsn
    .split('(class ')
    .slice(1)
    .find((c) => new RegExp(`^[^\\n]*\\b${net}\\b`).test(c)) ?? '';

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

  // KiCad 10 hands the names of the classes a project defines back as wxStrings,
  // which no str key finds: the pad-clearance step looked each net's class up
  // by name, found only Default, and skipped every net in a class of the project
  it("a pad's own clearance reaches the router when its net is in a class the project defines", async (ctx) => {
    if (!python) return ctx.skip();
    const dir = await scratch();
    const board = path.join(dir, 'b.kicad_pcb');
    await askClearance(board, 'U1', '1'); // on VCC, in the Power class (0.5 mm tracks, 0.3 mm clearance)
    const { exitCode, reply } = await helper('export', board, path.join(dir, 'b.dsn'));
    expect(exitCode).toBe(0);
    expect(reply).toMatchObject({ ok: true, pad_clearance_classes: 1, pad_clearance_nets: 1 });
    const dsn = await readFile(path.join(dir, 'b.dsn'), 'utf8');
    expect(classOf(dsn, 'VCC')).toMatch(/\(rule\s*\(width 500\)\s*\(clearance 600\)/); // the class's width, the pad's clearance
    expect(classOf(dsn, 'GND')).toMatch(/\(rule\s*\(width 500\)\s*\(clearance 300\)/); // the rest of the class as it was
  });

  it("a pad's own clearance reaches the router when its net is in the Default class", async (ctx) => {
    if (!python) return ctx.skip();
    const dir = await scratch();
    const board = path.join(dir, 'b.kicad_pcb');
    await askClearance(board, 'J1', '3'); // on SIG_IN, in Default (0.25 mm tracks, 0.2 mm clearance)
    const { exitCode, reply } = await helper('export', board, path.join(dir, 'b.dsn'));
    expect(exitCode).toBe(0);
    expect(reply).toMatchObject({ ok: true, pad_clearance_classes: 1, pad_clearance_nets: 1 });
    const dsn = await readFile(path.join(dir, 'b.dsn'), 'utf8');
    expect(classOf(dsn, 'SIG_IN')).toMatch(/^"Default \(pad clearance 0\.6 mm\)"[\s\S]*?\(rule\s*\(width 250\)\s*\(clearance 600\)/);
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
