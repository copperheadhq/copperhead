/**
 * Score any set of schematics on one table: the gated composite (which needs
 * the drafting standard's conventions) beside the convention-free wiring-style
 * composite and its raw ratios. The point is calibration: human-drawn sheets
 * and engine drafts of comparable circuits side by side.
 *
 * Usage:
 *   npm run scoresheets                       KiCad demos corpus + the reference boards
 *   npm run scoresheets -- path/a.kicad_sch dir/   any sheets or project directories
 *   COPPERHEAD_CORPUS_DIR=... npm run scoresheets
 *
 * A project file identifies the root sheet. Without one, use the directory's
 * namesake or its only sheet. Pass a file to disambiguate. No LLM or network.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { scoreSchematic, measureWiringStyle } from '../src/kicad/score.js';
import { readSheetGeometry } from '../src/kicad/sexp.js';

const CORPUS = process.env.COPPERHEAD_CORPUS_DIR ?? '/usr/share/kicad/demos';
const REFERENCES = path.join('manual-tests', 'reference-boards');

function sheetOf(p: string): string {
  if (statSync(p).isFile()) {
    if (!p.endsWith('.kicad_sch')) throw new Error('expected a .kicad_sch file');
    return p;
  }
  const files = readdirSync(p, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name);
  const projects = files.filter((f) => f.endsWith('.kicad_pro'));
  const sheets = files.filter((f) => f.endsWith('.kicad_sch'));
  const name = path.basename(p);
  if (projects.length) {
    const project = projects.includes(name + '.kicad_pro') ? name + '.kicad_pro' : projects[0]!;
    if (projects.length > 1 && project !== name + '.kicad_pro') {
      throw new Error('multiple projects, pass a schematic file');
    }
    const root = path.basename(project, '.kicad_pro') + '.kicad_sch';
    if (!sheets.includes(root)) throw new Error('missing root ' + root);
    return path.join(p, root);
  }
  const own = name + '.kicad_sch';
  if (sheets.includes(own)) return path.join(p, own);
  if (!sheets.length) throw new Error('no schematic found');
  if (sheets.length > 1) throw new Error('multiple sheets, pass a schematic file');
  return path.join(p, sheets[0]!);
}

const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const targets = args.map((p) => ({ name: path.basename(p, '.kicad_sch'), input: p }));
if (!args.length) {
  if (existsSync(CORPUS)) {
    for (const d of readdirSync(CORPUS).sort()) {
      const input = path.join(CORPUS, d);
      if (d.endsWith('.kicad_sch') || statSync(input).isDirectory()) targets.push({ name: `demo:${d}`, input });
    }
  }
  if (existsSync(REFERENCES)) {
    for (const d of readdirSync(REFERENCES).sort()) {
      const input = path.join(REFERENCES, d, 'reference', `${d}.kicad_sch`);
      if (existsSync(input)) targets.push({ name: `ref:${d}`, input });
    }
  }
}

const f2 = (n: number): string => n.toFixed(2);
const rows: string[][] = [['sheet', 'parts', '2-pin attached', 'islands', 'power/part', 'labels/part', 'crossings', 'style', 'composite']];
for (const t of targets) {
  try {
    const sheet = sheetOf(t.input);
    const sheets = await readSheetGeometry(sheet);
    const ws = measureWiringStyle(sheets);
    const r = await scoreSchematic(sheet, { docsDir: null });
    const m = (name: string): number => r.metrics.find((x) => x.name === name)?.raw ?? Number.NaN;
    rows.push([
      t.name,
      String(ws.parts),
      ws.twoPin ? f2(ws.twoPinAttached / ws.twoPin) : '-',
      ws.twoPin ? f2(ws.twoPinIslands / ws.twoPin) : '-',
      ws.parts ? f2(ws.powerSymbols / ws.parts) : '-',
      ws.parts ? f2(ws.labels / ws.parts) : '-',
      String(m('wire-crossings')),
      f2(r.style.composite),
      `${f2(r.composite)}${r.cap ? ' (cap)' : ''}`,
    ]);
  } catch (err) {
    process.exitCode = 1;
    rows.push([t.name, 'error', (err as Error).message.slice(0, 60), '', '', '', '', '', '']);
  }
}
const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
for (const r of rows) console.log(r.map((c, i) => (i === 0 ? (c ?? '').padEnd(widths[i]!) : (c ?? '').padStart(widths[i]!))).join('  '));
