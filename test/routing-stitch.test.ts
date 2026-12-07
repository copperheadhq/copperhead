// The thermal stitch picks its pads from KiCad's own starved_thermal findings
// (design D2): only pads the route starved, never ones the board already had.
import { describe, expect, it } from 'vitest';
import { splitPours, starvedPads } from '../src/routing-engine/route.js';
import type { CheckReport } from '../src/kicad/report.js';

const starved = (layer: string, pad: string, extra = ''): CheckReport['violations'][number] => ({
  type: 'starved_thermal',
  severity: 'error',
  description: `Thermal relief connection to zone incomplete (layer ${layer}; zone min spoke count 2; actual 1${extra})`,
  items: [{ description: `Zone [GND] on ${layer}, priority 0` }, { description: pad }],
});
const report = (violations: CheckReport['violations']): CheckReport => ({ ok: false, violations } as CheckReport);

describe('starvedPads', () => {
  it('names each pad the route starved as ref:pad:layer, sorted and once', () => {
    const after = report([
      starved('B.Cu', 'PTH pad 8 [GND] of U2'),
      starved('B.Cu', 'PTH pad 3 [GND] of U2', '; 1 spokes connected to isolated island'),
      starved('F.Cu', 'Pad 2 [GND] of C10 on F.Cu'),
      starved('B.Cu', 'PTH pad 8 [GND] of U2'),
    ]);
    expect(starvedPads(after, report([]))).toEqual(['C10:2:F.Cu', 'U2:3:B.Cu', 'U2:8:B.Cu']);
  });

  it('leaves out pads the board was starving before it was routed', () => {
    const before = report([starved('B.Cu', 'PTH pad 8 [GND] of U2')]);
    const after = report([starved('B.Cu', 'PTH pad 8 [GND] of U2'), starved('F.Cu', 'PTH pad 1 [GND] of J1')]);
    expect(starvedPads(after, before)).toEqual(['J1:1:F.Cu']);
  });

  it('keeps a renamed layer whole when its name has a space (review #545, finding 7)', () => {
    const after = report([starved('Power Plane', 'PTH pad 2 [GND] of J1')]);
    expect(starvedPads(after, report([]))).toEqual(['J1:2:Power Plane']);
  });

  it('ignores every other finding', () => {
    const other = { ...starved('B.Cu', 'PTH pad 8 [GND] of U2'), type: 'clearance' };
    expect(starvedPads(report([other]), report([]))).toEqual([]);
  });
});

describe('splitPours', () => {
  it('names each net with a pour at either end of an unrouted connection', () => {
    const r = {
      ok: true,
      violations: [],
      unroutedConnections: ['GND: a zone at (157.5, 79.6) to a zone at (157.5, 79.6)', 'VCC: U1.1 to C1.2', '+3V3: R1.2 to a zone at (10, 20)', 'GND: J1.1 to a zone at (3, 4)'],
    } as unknown as CheckReport;
    expect(splitPours(r)).toEqual(['+3V3', 'GND']);
    expect(splitPours({ ok: true, violations: [] } as unknown as CheckReport)).toEqual([]);
  });
});
