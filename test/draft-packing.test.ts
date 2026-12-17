import { describe, expect, it } from 'vitest';
import { packGroups } from '../src/kicad/draft/packing.js';

// Inside the 10 mm frame, rounded inwards to the 1.27 mm grid.
const a4 = { w: 217, h: 149, cornerX: 131, cornerY: 122 };

describe('measured group packing', () => {
  // #470, group dimensions in mm as reported on A3, in subsystem order.
  const sizes = [[118, 39], [69, 62], [95, 80], [85, 80], [38, 34], [29, 52], [107, 52], [36, 38]];
  it.each([
    { order: [0, 1, 2, 3, 4, 5, 6, 7], height: 143, width: 204 },
    { order: [2, 3, 6, 0, 1, 5, 7, 4], height: 130, width: 199 },
  ])('fits the TPS5430 boxes on A4 in order $order', ({ order, height, width }) => {
    const boxes = order.map((i) => ({ w: Math.round(sizes[i]![0]! / 1.27), h: Math.round(sizes[i]![1]! / 1.27) }));
    const points = packGroups(boxes, a4, 4)!;
    expect(points).toHaveLength(8);
    expect(packGroups(boxes, a4, 4)).toEqual(points);
    const right = points.map((p, i) => p.x + boxes[i]!.w);
    const bottom = points.map((p, i) => p.y + boxes[i]!.h);
    expect(Math.max(...bottom)).toBe(height);
    expect(Math.max(...right)).toBe(width);
    for (const [i, { x, y }] of points.entries()) {
      expect(x >= 0 && y >= 0 && Number.isInteger(x) && Number.isInteger(y)).toBe(true);
      expect(right[i]! <= a4.cornerX || bottom[i]! <= a4.cornerY).toBe(true);
      for (let j = 0; j < i; j++) expect(x >= right[j]! + 4 || y >= bottom[j]! + 4).toBe(true);
    }
  });

  it('uses the space beside the title block and rejects one extra unit despite spare area', () => {
    const top = { w: 217, h: 122 };
    expect(packGroups([top, { w: 131, h: 23 }], a4, 4)).toEqual([{ x: 0, y: 0 }, { x: 0, y: 126 }]);
    expect(packGroups([top, { w: 132, h: 22 }], a4, 4)).toBeNull();
  });

  it('keeps only complete placements under the search budget', () => {
    // Five across for three rows, then only three beside the title block.
    const boxes = Array.from({ length: 18 }, () => ({ w: 40, h: 30 }));
    const fit = packGroups(boxes, a4, 4);
    expect(fit).toHaveLength(18);
    expect(packGroups(boxes, a4, 4)).toEqual(fit);
    expect(packGroups([...boxes, { w: 40, h: 30 }], a4, 4)).toBeNull();
  });
});
