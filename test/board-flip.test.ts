import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import { bootstrapKicadProject } from '../src/kicad/bootstrap.js';
import { draftSchematic } from '../src/kicad/draft/draft.js';
import { resolveKicadCli } from '../src/kicad/cli.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';
import { flipFootprint, footprintSide, instantiateFootprint, moveFootprint, populateBoard } from '../src/kicad/populate.js';
import { normalizeReport } from '../src/kicad/report.js';
import { importKicadBoard } from '../src/pcb-ir/import-kicad.js';
import { dispatchTool, type RunContext } from '../src/agent/tools.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import { Transcript } from '../src/agent/transcript.js';
import { loadConfig } from '../src/config.js';
import { buildSystemPrompt } from '../src/agent/prompts.js';
import { STAGES } from '../src/commands/create.js';
import { seededKicadConfig } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRAFT_FIXTURE = path.join(ROOT, 'test', 'fixtures', 'draft');
const SYMLIB = path.join(ROOT, 'test', 'fixtures', 'symlib');
const LDO_BOARD = path.join(ROOT, 'test', 'fixtures', 'pcb-ir', 'ldo.kicad_pcb');
const SCH = 'demo-board.kicad_sch';
const PCB = 'demo-board.kicad_pcb';

let stock: string;
let emptyConfig: string;
let seededConfig: string;
const hermetic = (): NodeJS.ProcessEnv => ({ ...process.env, KICAD_CONFIG_HOME: emptyConfig });
const seeded = (): NodeJS.ProcessEnv => ({ ...process.env, KICAD_CONFIG_HOME: seededConfig });

const dirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  stock = (await footprintSearchDirs())[0]!;
  emptyConfig = await mkdtemp(path.join(tmpdir(), 'copperhead-flip-empty-'));
  seededConfig = (await seededKicadConfig(stock)).dir;
});

afterAll(async () => {
  await rm(emptyConfig, { recursive: true, force: true });
  await rm(seededConfig, { recursive: true, force: true });
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function makeCtx(repo: string): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'test-flip',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: true,
    changeId: 'add-back-side',
    proposalValidated: true,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    lastLegibility: null,
    lastScore: null,
    repairCycles: 0,
    finishRequest: null,
  };
}

describe('footprintSide and flipFootprint (#544)', () => {
  it('reads front/back side and rejects non-copper or unknown footprints', () => {
    const board = `(kicad_pcb
\t(footprint "Test:Front"
\t\t(layer "F.Cu")
\t\t(at 10 10)
\t\t(property "Reference" "U1" (at 0 0 0) (layer "F.SilkS"))
\t)
\t(footprint "Test:Back"
\t\t(layer "B.Cu")
\t\t(at 20 20)
\t\t(property "Reference" "U2" (at 0 0 0) (layer "B.SilkS"))
\t)
\t(footprint "Test:NonCopper"
\t\t(layer "Dwgs.User")
\t\t(at 30 30)
\t\t(property "Reference" "G1" (at 0 0 0) (layer "Dwgs.User"))
\t)
)\n`;
    expect(footprintSide(board, 'U1')).toBe('front');
    expect(footprintSide(board, 'U2')).toBe('back');
    expect(() => footprintSide(board, 'G1')).toThrow(/not on a copper side/);
    expect(() => footprintSide(board, 'X9')).toThrow(/no footprint with refdes X9/);
  });

  it('flips fixture parts to the back and restores exact bytes on a second flip', async () => {
    const ldo = await readFile(LDO_BOARD, 'utf8');
    for (const ref of ['U1', 'C1', 'C2', 'R1', 'H1']) {
      expect(footprintSide(ldo, ref)).toBe('front');
      const once = flipFootprint(ldo, ref);
      expect(footprintSide(once, ref)).toBe('back');
      const twice = flipFootprint(once, ref);
      expect(twice).toBe(ldo);
    }
    // Check specific fixture transforms on U1 (at 10.78 10 90)
    const flippedU1 = flipFootprint(ldo, 'U1');
    expect(flippedU1).toContain('(layer "B.Cu")');
    expect(flippedU1).toContain('(at 10.78 10 90)');
    expect(flippedU1).toContain('(at 0 2.4 90)');
    expect(flippedU1).toContain('(layer "B.SilkS")');
    expect(flippedU1).toContain('(layer "B.Fab")');
    expect(flippedU1).toContain('(effects (font (size 1.27 1.27)) (justify mirror))');
    expect(flippedU1).toContain('(pad "1" smd roundrect (at -0.95 -1.1 90) (size 0.6 1.1) (layers "B.Cu" "B.Paste" "B.Mask")');
    // C1 has 270-degree text angles; half-turn stays 270 and flips back cleanly
    const flippedC1 = flipFootprint(ldo, 'C1');
    expect(flippedC1).toContain('(at 13.7 11.4 270)');
    expect(flippedC1).toContain('(at 0 1.43 270)');
    // R1 had omitted zero angle on footprint and pads; flip gives 180 and flip-back omits 0 again
    const flippedR1 = flipFootprint(ldo, 'R1');
    expect(flippedR1).toContain('(at 20 7 180)');
    expect(flippedR1).toContain('(pad "1" smd roundrect (at -0.775 0 180)');
  });

  it('preserves omitted zero angle on text (at x y) so flip-twice is byte-identical', () => {
    const board = `(kicad_pcb
\t(footprint "Legacy:R_0603"
\t\t(layer "F.Cu")
\t\t(at 10 10)
\t\t(fp_text reference "R1" (at 0 -1.43) (layer "F.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t)
)\n`;
    const once = flipFootprint(board, 'R1');
    expect(once).toContain('(fp_text reference "R1" (at 0 1.43) (layer "B.SilkS")');
    expect(flipFootprint(once, 'R1')).toBe(board);
  });

  it('flips an instantiated KiCad 5 footprint with unquoted layers and restores exact bytes', async () => {
    const legacyMod = `(module R_0603_1608Metric (layer F.Cu) (tedit 5F68FEEE)
  (attr smd)
  (fp_text reference REF** (at 0 -1.43) (layer F.SilkS)
    (effects (font (size 1 1) (thickness 0.15)))
  )
  (fp_text value R_0603_1608Metric (at 0 1.43) (layer F.Fab)
    (effects (font (size 1 1) (thickness 0.15)))
  )
  (fp_line (start -0.8 0.4125) (end -0.8 -0.4125) (layer F.Fab) (width 0.1))
  (pad 1 smd roundrect (at -0.7875 0) (size 0.875 0.95) (layers F.Cu F.Paste F.Mask) (roundrect_rratio 0.25))
  (pad 2 smd roundrect (at 0.7875 0) (size 0.875 0.95) (layers F.Cu F.Paste F.Mask) (roundrect_rratio 0.25))
)\n`;
    const fp = instantiateFootprint(legacyMod, {
      fpId: 'Legacy:R_0603_1608Metric',
      ref: 'R7',
      value: '10k',
      uuid: '00000000-0000-0000-0000-000000000007',
      at: { x: 110, y: 110 },
      path: '/x',
      sheetname: '/',
      sheetfile: 'demo.kicad_sch',
      padNet: () => undefined,
    });
    const board = `(kicad_pcb (version 20240108) (generator "pcbnew")\n\t(general (thickness 1.6))\n\t(paper "A4")\n\t(layers\n\t\t(0 "F.Cu" signal)\n\t\t(31 "B.Cu" signal)\n\t\t(44 "Edge.Cuts" user)\n\t)\n\t(net 0 "")\n${fp}\n)\n`;
    expect(footprintSide(board, 'R7')).toBe('front');
    const once = flipFootprint(board, 'R7');
    expect(footprintSide(once, 'R7')).toBe('back');
    expect(once).toContain('(layer B.Cu)');
    expect(once).toContain('(layer B.SilkS)');
    expect(once).toContain('(layers B.Cu B.Paste B.Mask)');
    expect(flipFootprint(once, 'R7')).toBe(board);
  });

  it('toggles (justify mirror) on side-layer text as KiCad does, restoring mismatched inputs', () => {
    const frontWithMirror = `(kicad_pcb
\t(footprint "Test:Part"
\t\t(layer "F.Cu")
\t\t(at 10 10)
\t\t(property "Reference" "R1" (at 0 -1.4 0) (layer "F.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)) (justify mirror))
\t\t)
\t)
)\n`;
    const flippedToBack = flipFootprint(frontWithMirror, 'R1');
    expect(flippedToBack).toContain('(layer "B.SilkS")');
    expect(flippedToBack).not.toContain('mirror');
    expect(flipFootprint(flippedToBack, 'R1')).toBe(frontWithMirror);

    const backWithoutMirror = `(kicad_pcb
\t(footprint "Test:Part"
\t\t(layer "B.Cu")
\t\t(at 10 10)
\t\t(property "Reference" "R1" (at 0 1.4 0) (layer "B.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t)
)\n`;
    const flippedToFront = flipFootprint(backWithoutMirror, 'R1');
    expect(flippedToFront).toContain('(layer "F.SilkS")');
    expect(flippedToFront).toContain('(justify mirror)');
    expect(flipFootprint(flippedToFront, 'R1')).toBe(backWithoutMirror);
  });

  it('mirrors graphics, custom pads, chamfers, text variants, and board-coordinate zones', () => {
    const board = `(kicad_pcb
\t(footprint "Test:Complex"
\t\t(layer "F.Cu")
\t\t(at 100 50 unlocked)
\t\t(property "Reference" "U1" (at 0 -2 45) (layer "F.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)) (justify left))
\t\t)
\t\t(property "Value" "VAL" (at 0 2 0) (layer "F.Fab")
\t\t\t(effects
\t\t\t\t(font (size 1 1) (thickness 0.15))
\t\t\t)
\t\t)
\t\t(fp_text user "NOTE" (at 1 3 0) (layer "Cmts.User")
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t\t(fp_text user "KO" (at 0 2 0) (layer "F.SilkS" knockout)
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t\t(fp_text_box "BOX" (start -2 -1) (end 2 3) (layer "F.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t\t(fp_text_box "ROT" (pts (xy -2 -1) (xy 1 -3) (xy 3 -1) (xy 0 1)) (angle 45) (layer "F.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t\t(fp_line (start -1 2) (end 1 -3) (stroke (width 0.12)) (layer "F.SilkS"))
\t\t(fp_rect (start -2 -1) (end 2 1) (stroke (width 0.1)) (layer "F.CrtYd"))
\t\t(fp_circle (center 0 1.5) (end 0.5 1.5) (stroke (width 0.1)) (layer "F.Fab"))
\t\t(fp_arc (start -1 1) (mid 0 2) (end 1 1) (stroke (width 0.1)) (layer "F.SilkS"))
\t\t(fp_poly (pts (xy -1 1) (xy 1 2)) (stroke (width 0.1)) (layer "Dwgs.User"))
\t\t(pad "1" smd roundrect (at -1 2 90 unlocked) (size 1 2) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (chamfer top_left bottom_right) (rect_delta 0.2 -0.3))
\t\t(pad "2" thru_hole oval (at 2 -1) (size 1.6 2) (drill oval 0.8 1.2 (offset 0.1 -0.2)) (layers "*.Cu" "*.Mask"))
\t\t(pad "3" smd custom (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask")
\t\t\t(options (clearance outline) (anchor rect))
\t\t\t(primitives
\t\t\t\t(gr_poly (pts (xy -0.5 0.5) (xy 0.5 1)) (width 0) (fill yes))
\t\t\t)
\t\t)
\t\t(zone (net 0) (net_name "") (layer "F.Cu") (name "keepout")
\t\t\t(keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
\t\t\t(polygon (pts (xy 98 48) (xy 105 52)))
\t\t)
\t)
)\n`;
    const once = flipFootprint(board, 'U1');
    expect(once).toContain('(at 100 50 180 unlocked)');
    expect(once).toContain('(property "Reference" "U1" (at 0 2 135) (layer "B.SilkS")');
    expect(once).toContain('(justify right mirror)');
    expect(once).toContain('(property "Value" "VAL" (at 0 -2 0) (layer "B.Fab")');
    expect(once).toContain('(fp_text user "NOTE" (at 1 -3 0) (layer "Cmts.User")');
    expect(once).toContain('(fp_text user "KO" (at 0 -2 0) (layer "B.SilkS" knockout)');
    expect(once).toContain('(fp_text_box "BOX" (start -2 1) (end 2 -3) (angle 180) (layer "B.SilkS")');
    expect(once).toContain('(angle 180)');
    expect(once).toContain('(fp_text_box "ROT" (pts (xy -2 1) (xy 1 3) (xy 3 1) (xy 0 -1)) (angle 135) (layer "B.SilkS")');
    expect(once).toContain('(fp_line (start -1 -2) (end 1 3) (stroke (width 0.12)) (layer "B.SilkS"))');
    expect(once).toContain('(fp_rect (start -2 1) (end 2 -1) (stroke (width 0.1)) (layer "B.CrtYd"))');
    expect(once).toContain('(fp_circle (center 0 -1.5) (end 0.5 -1.5) (stroke (width 0.1)) (layer "B.Fab"))');
    expect(once).toContain('(fp_arc (start -1 -1) (mid 0 -2) (end 1 -1) (stroke (width 0.1)) (layer "B.SilkS"))');
    expect(once).toContain('(fp_poly (pts (xy -1 -1) (xy 1 -2)) (stroke (width 0.1)) (layer "Dwgs.User"))');
    expect(once).toContain('(pad "1" smd roundrect (at -1 -2 90 unlocked) (size 1 2) (layers "B.Cu" "B.Paste" "B.Mask") (roundrect_rratio 0.25) (chamfer bottom_left top_right) (rect_delta 0.2 0.3))');
    expect(once).toContain('(drill oval 0.8 1.2 (offset 0.1 0.2))');
    expect(once).toContain('(layers "*.Cu" "*.Mask")');
    expect(once).toContain('(gr_poly (pts (xy -0.5 -0.5) (xy 0.5 -1)) (width 0) (fill yes))');
    expect(once).toContain('(zone (net 0) (net_name "") (layer "B.Cu") (name "keepout")');
    expect(once).toContain('(polygon (pts (xy 102 48) (xy 95 52)))');

    // User layer text must not gain mirror; knockout silk text must gain mirror
    const noteLine = once.slice(once.indexOf('(fp_text user "NOTE"'), once.indexOf('(fp_text user "KO"'));
    expect(noteLine).not.toContain('mirror');
    const koLine = once.slice(once.indexOf('(fp_text user "KO"'), once.indexOf('(fp_text_box "BOX"'));
    expect(koLine).toContain('(justify mirror)');
    const boxLine = once.slice(once.indexOf('(fp_text_box "BOX"'), once.indexOf('(fp_text_box "ROT"'));
    expect(boxLine).toContain('(justify mirror)');

    expect(flipFootprint(once, 'U1')).toBe(board);
  });
  const oneFootprint = (body: string, at = '(at 10 10)'): string => `(kicad_pcb
\t(footprint "Test:Part"
\t\t(layer "F.Cu")
\t\t${at}
\t\t(property "Reference" "R1" (at 0 0) (layer "F.SilkS")
\t\t\t(effects (font (size 1 1) (thickness 0.15)))
\t\t)
\t\t${body}
\t)
)\n`;
  const FONT = '(font (size 1 1) (thickness 0.15))';

  it.each([
    ['(unlocked yes) at 90', '(at 1 2 90) (unlocked yes)', '(at 1 -2 270) (unlocked yes)'],
    ['(unlocked yes) at -45', '(at 1 2 -45) (unlocked yes)', '(at 1 -2 -315) (unlocked yes)'],
    ['trailing unlocked at 45', '(at 1 2 45 unlocked)', '(at 1 -2 315 unlocked)'],
    ['(unlocked yes) with no angle', '(at 1 2) (unlocked yes)', '(at 1 -2) (unlocked yes)'],
  ])('flips text KiCad does not keep upright: %s', (_, before, after) => {
    const board = oneFootprint(`(fp_text user "T" ${before} (layer "F.SilkS") (effects ${FONT} (justify left)))`);
    const once = flipFootprint(board, 'R1');
    expect(once).toContain(`(fp_text user "T" ${after} (layer "B.SilkS") (effects ${FONT} (justify left mirror)))`);
    expect(flipFootprint(once, 'R1')).toBe(board);
  });

  it.each([
    ['0', 'left', '0', 'left'],
    ['30', 'right', '150', 'left'],
    ['45', 'left', '135', 'right'],
    ['90', 'left top', '90', 'right bottom'],
    ['180', 'left', '180', 'right'],
    ['270', 'left', '270', 'left'],
    ['315', 'bottom', '225', 'bottom'],
    ['-90', 'left', '-90', 'left'],
    ['-45', 'left', '-135', 'left'],
  ])('flips upright text at %s with (justify %s) the way KiCad does', (angle, justify, flipped, swapped) => {
    const board = oneFootprint(`(fp_text user "T" (at 1 2 ${angle}) (layer "F.SilkS") (effects ${FONT} (justify ${justify})))`);
    const once = flipFootprint(board, 'R1');
    expect(once).toContain(`(fp_text user "T" (at 1 -2 ${flipped}) (layer "B.SilkS") (effects ${FONT} (justify ${swapped} mirror)))`);
    expect(flipFootprint(once, 'R1')).toBe(board);
  });

  it('mirrors a footprint point, stored in board coordinates, and swaps its side', () => {
    const board = oneFootprint('(point (at 11.27 15.07) (size 2) (layer "F.Fab"))');
    const once = flipFootprint(board, 'R1');
    expect(once).toContain('(point (at 8.73 15.07) (size 2) (layer "B.Fab"))');
    expect(flipFootprint(once, 'R1')).toBe(board);
  });

  it.each([
    ['fp_line', '(start 1 2) (end 3 4)'],
    ['fp_rect', '(start 1 2) (end 3 4)'],
    ['fp_circle', '(center 1 2) (end 3 4)'],
    ['fp_arc', '(start 1 2) (mid 2 3) (end 3 4)'],
    ['fp_poly', '(pts (xy 1 2) (xy 3 4) (xy 5 6))'],
  ])('swaps a plural (layers …) list on %s', (tag, points) => {
    const board = oneFootprint(`(${tag} ${points} (layers "F.Cu" "F.Mask"))`);
    const once = flipFootprint(board, 'R1');
    expect(once).toContain('(layers "B.Cu" "B.Mask")');
    expect(flipFootprint(once, 'R1')).toBe(board);
  });

  it.each(['(start 1 2) (end 3 4) (margins 1 1 1 1)', '(pts (xy 1 2) (xy 3 2) (xy 3 4) (xy 1 4)) (margins 1 1 1 1)'])(
    'keeps (angle 180) before the layer on a text box, so two flips restore it: %s',
    (shape) => {
      for (const sep of [' ', '\n\t\t\t']) {
        const board = oneFootprint(`(fp_text_box "B" ${shape}${sep}(angle 180)${sep}(layer "F.SilkS")${sep}(effects ${FONT}))`);
        const once = flipFootprint(board, 'R1');
        expect(once).not.toContain('(angle');
        expect(flipFootprint(once, 'R1')).toBe(board);
      }
    },
  );

  it.each([
    ['(tenting (front yes) (back none))', '(tenting (front none) (back yes))'],
    ['(tenting front)', '(tenting back)'],
    ['(tenting front back)', '(tenting front back)'],
  ])('moves pad %s to the other side', (before, after) => {
    const board = oneFootprint(`(pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") ${before})`);
    const once = flipFootprint(board, 'R1');
    expect(once).toContain(after);
    expect(flipFootprint(once, 'R1')).toBe(board);
  });

  it.each(['image', 'barcode', 'table'])('refuses a footprint with a(n) %s', (tag) => {
    const board = oneFootprint(`(${tag} (layer "F.SilkS"))`);
    expect(() => flipFootprint(board, 'R1')).toThrow(`cannot flip R1: it has a${tag === 'image' ? 'n' : ''} ${tag}`);
  });

  it('refuses inner-layer items only on a board that has inner copper layers', () => {
    const two = oneFootprint('(fp_line (start 1 2) (end 3 4) (layer "In1.Cu"))');
    expect(flipFootprint(two, 'R1')).toContain('(fp_line (start 1 -2) (end 3 -4) (layer "In1.Cu"))');
    const four = two.replace('(kicad_pcb\n', '(kicad_pcb\n\t(layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal))\n');
    expect(() => flipFootprint(four, 'R1')).toThrow('cannot flip R1: it uses inner copper layers');
  });

  it.each(['-90', '-45', '-135', '90', '270'])('restores a footprint and pad written at %s degrees', (angle) => {
    const board = oneFootprint(`(pad "1" smd rect (at 1 0 ${angle}) (size 1 1) (layers "F.Cu"))`, `(at 120 60 ${angle})`);
    const once = flipFootprint(board, 'R1');
    expect(flipFootprint(once, 'R1')).toBe(board);
    if (angle === '-45') expect(once).toContain('(at 120 60 -135)');
  });

  it('gives text with no effects block the 1.27 mm size KiCad loads it at, on one line or several', () => {
    for (const text of ['(fp_text user "T" (at 0 -1) (layer "F.SilkS"))', '(fp_text user "T" (at 0 -1) (layer "F.SilkS")\n\t\t)']) {
      const board = oneFootprint(text);
      const once = flipFootprint(board, 'R1');
      expect(once.slice(once.indexOf('(fp_text user'))).toContain('(effects (font (size 1.27 1.27)) (justify mirror))');
      expect(flipFootprint(once, 'R1')).toBe(board);
    }
  });

  it('removes a mirror-only node that shares a line with its siblings or touches them', () => {
    for (const gap of [' ', '']) {
      const board = oneFootprint(`(fp_text user "T" (at 0 -1) (layer "B.SilkS") (effects ${FONT}${gap}(justify mirror)))`);
      expect(flipFootprint(board, 'R1')).toContain(`(layer "F.SilkS") (effects ${FONT}))`);
    }
  });

  it('leaves an (at …) it cannot parse unchanged', () => {
    const board = oneFootprint('(fp_text user "T" (at) (layer "F.SilkS"))');
    expect(flipFootprint(board, 'R1')).toContain('(fp_text user "T" (at) (layer "B.SilkS")');
  });

  it.each([
    ['a padstack with per-layer copper', '(pad "1" thru_hole rect (at 0 0) (size 1 2) (drill 0.5) (layers "*.Cu") (padstack (mode front_inner_back) (layer "B.Cu" (shape oval) (size 1.4 1))))'],
    ['a dimension', '(dimension (type aligned) (layer "F.Fab") (pts (xy 0 0) (xy 1 0)))'],
  ])('refuses to flip a footprint with %s', (what, body) => {
    expect(() => flipFootprint(oneFootprint(body), 'R1')).toThrow(`cannot flip R1: it has ${what}`);
  });
});

describe('move_footprint handler with side (#544)', () => {
  async function setupBoardRepo(): Promise<string> {
    const repo = await makeTmp('copperhead-flip-handler-');
    await mkdir(path.join(repo, '.copperhead'), { recursive: true });
    await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ board: 'board.kicad_pcb' }), 'utf8');
    await cp(LDO_BOARD, path.join(repo, 'board.kicad_pcb'));
    return repo;
  }

  it('omitted side keeps current side, back flips before moving/rotating, same side is a no-op flip, front flips back', async () => {
    const repo = await setupBoardRepo();
    const ctx = await makeCtx(repo);
    const boardPath = path.join(repo, 'board.kicad_pcb');

    // Omitted side keeps front
    const res1 = await dispatchTool(ctx, 'move_footprint', { ref: 'U1', x: 15, y: 12, rotation: 0 });
    expect(res1).toContain('moved U1 to (15, 12) at 0°');
    expect(res1).not.toContain('mirrored to the back');
    expect(footprintSide(await readFile(boardPath, 'utf8'), 'U1')).toBe('front');

    // Flip to back with explicit rotation 90 -> final footprint rotation must be 90
    const res2 = await dispatchTool(ctx, 'move_footprint', { ref: 'U1', x: 16, y: 14, rotation: 90, side: 'back' });
    expect(res2).toContain('on the back side');
    expect(res2).toContain('mirrored to the back');
    const afterBack = await readFile(boardPath, 'utf8');
    expect(footprintSide(afterBack, 'U1')).toBe('back');
    expect(afterBack).toContain('(at 16 14 90)');
    expect(ctx.filesTouched.has('board.kicad_pcb')).toBe(true);

    // Calling side: 'back' again moves without flipping back to front
    const res3 = await dispatchTool(ctx, 'move_footprint', { ref: 'U1', x: 17, y: 15, side: 'back' });
    expect(res3).toContain('on the back side');
    expect(footprintSide(await readFile(boardPath, 'utf8'), 'U1')).toBe('back');

    // Flip back to front
    const res4 = await dispatchTool(ctx, 'move_footprint', { ref: 'U1', x: 17, y: 15, rotation: 0, side: 'front' });
    expect(res4).toContain('on the front side');
    expect(res4).not.toContain('mirrored to the back');
    const afterFront = await readFile(boardPath, 'utf8');
    expect(footprintSide(afterFront, 'U1')).toBe('front');
    expect(afterFront).not.toContain('(justify mirror)');
  });

  it('refuses invalid side or unknown refdes without touching the board', async () => {
    const repo = await setupBoardRepo();
    const ctx = await makeCtx(repo);
    const boardPath = path.join(repo, 'board.kicad_pcb');
    const before = await readFile(boardPath, 'utf8');

    const badSide = await dispatchTool(ctx, 'move_footprint', { ref: 'U1', x: 15, y: 12, side: 'inner' });
    expect(badSide).toContain('side must be "front" or "back"');
    expect(await readFile(boardPath, 'utf8')).toBe(before);
    expect(ctx.filesTouched.size).toBe(0);

    const badRef = await dispatchTool(ctx, 'move_footprint', { ref: 'Z9', x: 15, y: 12, side: 'back' });
    expect(badRef).toContain('not moved: no footprint with refdes Z9');
    expect(await readFile(boardPath, 'utf8')).toBe(before);
  });
  it.each([
    ['a duplicate refdes', '(kicad_pcb (footprint "A:B" (layer "F.Cu") (at 1 1) (property "Reference" "R1")) (footprint "A:B" (layer "F.Cu") (at 2 2) (property "Reference" "R1")))', 'more than one footprint has refdes R1'],
    ['no (at …)', '(kicad_pcb (footprint "A:B" (layer "F.Cu") (property "Reference" "R1")))', 'R1 has no (at …) placement'],
    ['a dimension', '(kicad_pcb (footprint "A:B" (layer "F.Cu") (at 1 1) (property "Reference" "R1") (dimension (layer "F.Fab"))))', 'cannot flip R1: it has a dimension'],
  ])('does not move a footprint with %s when asked to flip it', async (_, board, reason) => {
    const repo = await setupBoardRepo();
    const boardPath = path.join(repo, 'board.kicad_pcb');
    await writeFile(boardPath, board, 'utf8');
    const ctx = await makeCtx(repo);

    const res = await dispatchTool(ctx, 'move_footprint', { ref: 'R1', x: 15, y: 12, side: 'back' });
    expect(res).toContain(`not moved: ${reason}`);
    expect(await readFile(boardPath, 'utf8')).toBe(board);
    expect(ctx.filesTouched.size).toBe(0);
  });
});

describe('back-side placement DRC and pcb-ir parity (#544)', () => {
  it('flipped populated parts pass KiCad DRC without lib_footprint_mismatch or nonmirrored_text_on_back_layer and import as back', async () => {
    const repo = await makeTmp('copperhead-flip-drc-');
    await mkdir(path.join(repo, '.copperhead'), { recursive: true });
    await bootstrapKicadProject(repo, '# Demo board');
    await cp(path.join(DRAFT_FIXTURE, 'schematic.intent.json'), path.join(repo, 'schematic.intent.json'));
    await cp(path.join(DRAFT_FIXTURE, 'docs'), path.join(repo, 'docs'), { recursive: true });
    const draftRes = await draftSchematic({
      repoRoot: repo,
      schematic: SCH,
      intentPath: 'schematic.intent.json',
      docsDir: path.join(repo, 'docs'),
      symbolDirs: [SYMLIB],
    });
    if (!draftRes.ok) throw new Error(draftRes.message);
    await populateBoard({ repoRoot: repo, schematic: SCH, board: PCB, env: hermetic() });

    const boardPath = path.join(repo, PCB);
    const populated = await readFile(boardPath, 'utf8');
    // Flip C1 and U1 to the back and place at clean coordinates and rotations
    const placed = moveFootprint(
      flipFootprint(moveFootprint(flipFootprint(populated, 'C1'), 'C1', 108, 116, 270), 'U1'),
      'U1',
      118,
      113,
      90,
    );
    await writeFile(boardPath, placed, 'utf8');

    const drcOut = path.join(repo, 'drc.json');
    await execa(resolveKicadCli(), ['pcb', 'drc', '--format', 'json', '--output', drcOut, boardPath], {
      reject: false,
      env: seeded(),
    });
    const raw = JSON.parse(await readFile(drcOut, 'utf8')) as { violations: { type: string }[] };
    const report = normalizeReport(raw as Parameters<typeof normalizeReport>[0], 'drc');
    expect(raw.violations.filter((v) => v.type === 'lib_footprint_mismatch')).toEqual([]);
    expect(raw.violations.filter((v) => v.type === 'nonmirrored_text_on_back_layer')).toEqual([]);
    expect(report.intrinsic).toEqual([]);

    const ir = importKicadBoard(placed, { projectId: 'flip-demo', path: PCB });
    const byRef = new Map(Object.values(ir.components).map((c) => [c.refdes, c]));
    expect(byRef.get('C1')?.side).toBe('back');
    expect(byRef.get('U1')?.side).toBe('back');
    expect(byRef.get('R1')?.side).toBe('front');
  });

  it('flipped ESP32 module with footprint zones matches its library in KiCad DRC', async () => {
    const repo = await makeTmp('copperhead-flip-zones-');
    await mkdir(path.join(repo, '.copperhead'), { recursive: true });
    await bootstrapKicadProject(repo, '# Demo board');
    const boardPath = path.join(repo, PCB);
    const scaffold = await readFile(boardPath, 'utf8');
    const mod = await readFile(path.join(stock, 'RF_Module.pretty', 'ESP32-S3-WROOM-1.kicad_mod'), 'utf8');
    const fp = instantiateFootprint(mod, {
      fpId: 'RF_Module:ESP32-S3-WROOM-1',
      ref: 'U1',
      value: 'ESP32-S3-WROOM-1',
      uuid: '00000000-0000-4000-8000-000000000001',
      at: { x: 120, y: 120 },
      path: '/x',
      sheetname: '/',
      sheetfile: 'demo-board.kicad_sch',
      padNet: () => undefined,
    });
    const placed = scaffold.slice(0, scaffold.lastIndexOf(')')) + fp + '\n)\n';
    const flipped = moveFootprint(flipFootprint(placed, 'U1'), 'U1', 120, 120, 45);
    await writeFile(boardPath, flipped, 'utf8');

    const drcOut = path.join(repo, 'drc.json');
    await execa(resolveKicadCli(), ['pcb', 'drc', '--format', 'json', '--output', drcOut, boardPath], {
      reject: false,
      env: seeded(),
    });
    const raw = JSON.parse(await readFile(drcOut, 'utf8')) as { violations: { type: string }[] };
    expect(raw.violations.filter((v) => v.type === 'lib_footprint_mismatch')).toEqual([]);
    expect(raw.violations.filter((v) => v.type === 'nonmirrored_text_on_back_layer')).toEqual([]);
    expect(flipFootprint(flipFootprint(placed, 'U1'), 'U1')).toBe(placed);
  });

  it('stage-5 and do prompts document back-side placement via move_footprint', async () => {
    const layoutStage = STAGES.find((s) => s.name === 'layout-draft')!;
    const prompt = layoutStage.prompt('brief', 'docs/');
    expect(prompt).toContain('side: "back"');
    expect(prompt).toContain('move_footprint');

    const repo = await makeTmp('copperhead-flip-prompt-');
    const sys = await buildSystemPrompt(repo, await loadConfig(repo), {});
    expect(sys).toContain('move_footprint');
    expect(sys).toContain('flip a placed footprint');
  });
});
