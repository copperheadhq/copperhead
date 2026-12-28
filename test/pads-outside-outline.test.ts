import { describe, expect, it } from 'vitest';
import { padsOutsideOutline } from '../src/kicad/populate.js';

/** A board with the given Edge.Cuts items and footprints. */
const board = (edges: string, footprints: string): string =>
  `(kicad_pcb\n\t(version 20241229)\n${edges}\n${footprints}\n)\n`;

const rect = '\t(gr_rect (start 100 100) (end 130 120)\n\t\t(stroke (width 0.1) (type default))\n\t\t(layer "Edge.Cuts")\n\t)';

/** A two-pad part, pads 0.8 mm either side of its origin, as an 0603 resistor. */
const part = (ref: string, at: string, extra = ''): string =>
  `\t(footprint "Resistor_SMD:R_0603_1608Metric"\n\t\t(layer "F.Cu")\n\t\t(at ${at})\n` +
  `\t\t(property "Reference" "${ref}" (at 0 -1.43 0) (layer "F.SilkS"))\n` +
  `\t\t(pad "1" smd roundrect (at -0.8 0) (size 0.95 1) (layers "F.Cu"))\n` +
  `\t\t(pad "2" smd roundrect (at 0.8 0) (size 0.95 1) (layers "F.Cu"))\n${extra}\t)`;

/** A test point: one pad at its origin. */
const onePad = (ref: string, at: string): string =>
  `\t(footprint "TestPoint:TestPoint_Pad_D1.0mm"\n\t\t(layer "F.Cu")\n\t\t(at ${at})\n` +
  `\t\t(property "Reference" "${ref}" (at 0 -1.5 0) (layer "F.SilkS"))\n` +
  `\t\t(pad "1" smd circle (at 0 0) (size 1 1) (layers "F.Cu"))\n\t)`;

describe('padsOutsideOutline (AC-15.46)', () => {
  it('names a part left below the outline, pad by pad, and nothing inside it', () => {
    // the live run's R2: placed at y 122.98 on a 100..120 outline
    const text = board(rect, [part('R1', '110 110'), part('R2', '102.48 122.98')].join('\n'));
    expect(padsOutsideOutline(text)).toEqual([{ ref: 'R2', pads: ['R2.1', 'R2.2'] }]);
  });

  it('names only the pad past the edge of a part that straddles it', () => {
    const text = board(rect, part('R1', '129.5 110'));
    expect(padsOutsideOutline(text)).toEqual([{ ref: 'R1', pads: ['R1.2'] }]);
  });

  it("turns each pad with its footprint: KiCad's Y points down and angles turn counter-clockwise", () => {
    // at 90°, pad 2 (+0.8, 0) lands at (x, y - 0.8): above a part sitting 0.5 mm under the top edge
    expect(padsOutsideOutline(board(rect, part('R1', '110 100.5 90')))).toEqual([{ ref: 'R1', pads: ['R1.2'] }]);
    expect(padsOutsideOutline(board(rect, part('R1', '110 100.5 270')))).toEqual([{ ref: 'R1', pads: ['R1.1'] }]);
    expect(padsOutsideOutline(board(rect, part('R1', '110 100.5 0')))).toEqual([]);
  });

  it("leaves out a connector's non-plated peg past the edge", () => {
    const peg = '\t\t(pad "" np_thru_hole circle (at 0 -3) (size 1 1) (drill 1) (layers "*.Cu" "*.Mask"))\n';
    expect(padsOutsideOutline(board(rect, part('J1', '110 101', peg)))).toEqual([]);
  });

  it('reads a line-drawn outline with a cutout: a part in the notch is off the board', () => {
    // an L: the 100..130 x 100..120 box less its 115..130 x 110..120 corner
    const pts: [number, number][] = [[100, 100], [130, 100], [130, 110], [115, 110], [115, 120], [100, 120]];
    const lines = pts
      .map((p, i) => {
        const q = pts[(i + 1) % pts.length]!;
        return `\t(gr_line (start ${p[0]} ${p[1]}) (end ${q[0]} ${q[1]}) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))`;
      })
      .join('\n');
    const text = board(lines, [part('R1', '105 115'), part('R2', '122 115')].join('\n'));
    expect(padsOutsideOutline(text)).toEqual([{ ref: 'R2', pads: ['R2.1', 'R2.2'] }]);
  });

  it('judges a pad near a curved edge by the curve, not by coarse chords (review #596)', () => {
    // a 100 mm-radius round board: a 32-gon's chord at 5.625° sits at r 99.518,
    // so a pad at r 99.7 there is inside the board though outside the 32-gon
    const circle = '\t(gr_circle (center 0 0) (end 100 0) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))';
    const a = (5.625 * Math.PI) / 180;
    const at = (r: number): string => `${(r * Math.cos(a)).toFixed(4)} ${(r * Math.sin(a)).toFixed(4)}`;
    expect(padsOutsideOutline(board(circle, onePad('TP1', at(99.7))))).toEqual([]);
    expect(padsOutsideOutline(board(circle, onePad('TP1', at(100.3))))).toEqual([{ ref: 'TP1', pads: ['TP1.1'] }]);
    // the same for an arc: a rounded corner of radius 50 on a 100 x 100 board
    const rounded = [
      '\t(gr_line (start 0 0) (end 50 0) (layer "Edge.Cuts"))',
      '\t(gr_arc (start 50 0) (mid 85.3553 14.6447) (end 100 50) (layer "Edge.Cuts"))',
      '\t(gr_line (start 100 50) (end 100 100) (layer "Edge.Cuts"))',
      '\t(gr_line (start 100 100) (end 0 100) (layer "Edge.Cuts"))',
      '\t(gr_line (start 0 100) (end 0 0) (layer "Edge.Cuts"))',
    ].join('\n');
    // 0.03 mm inside the arc, midway between two of 16 chord samples, where a chord sits 0.06 mm inside it
    const b = -Math.PI / 2 + Math.PI / 64;
    const near = (r: number): string => `${(50 + r * Math.cos(b)).toFixed(4)} ${(50 + r * Math.sin(b)).toFixed(4)}`;
    expect(padsOutsideOutline(board(rounded, onePad('TP1', near(49.97))))).toEqual([]);
    expect(padsOutsideOutline(board(rounded, onePad('TP1', near(50.03))))).toEqual([{ ref: 'TP1', pads: ['TP1.1'] }]);
  });

  it('counts a cutout a footprint draws as off the board, turned with its footprint (review #596)', () => {
    // H1 at (110, 110) turned 90°, drawing a 2 mm-radius slot 5 mm along its own X: on the board at (110, 105)
    const slot =
      '\t(footprint "Custom:Slot"\n\t\t(layer "F.Cu")\n\t\t(at 110 110 90)\n\t\t(property "Reference" "H1" (at 0 0 0) (layer "F.SilkS"))\n' +
      '\t\t(fp_circle (center 5 0) (end 7 0) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))\n\t)';
    expect(padsOutsideOutline(board(rect, [slot, onePad('TP1', '110 105')].join('\n')))).toEqual([{ ref: 'TP1', pads: ['TP1.1'] }]);
    expect(padsOutsideOutline(board(rect, [slot, onePad('TP1', '115 110')].join('\n')))).toEqual([]);
  });

  it('finds none on a board with no outline', () => {
    expect(padsOutsideOutline(board('', part('R1', '500 500')))).toEqual([]);
  });
});
