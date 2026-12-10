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

  it('finds none on a board with no outline', () => {
    expect(padsOutsideOutline(board('', part('R1', '500 500')))).toEqual([]);
  });
});
