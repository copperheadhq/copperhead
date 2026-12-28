// What routeBoard compares (design D2, D9): the DRC findings a route adds,
// matched item by item, and the DSN identity, the same for the same routing
// input on every machine. Also the stale-fills sentence every caller reports (D4).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFills, dsnHash, newFindings } from '../src/routing-engine/route.js';
import { dsnDifferences } from './dsn-compare.js';
import type { CheckReport } from '../src/kicad/report.js';
import { placementAdded } from '../src/capabilities/route.js';

type V = CheckReport['violations'][number];
const dangling = (track: string, x: number, y: number): V => ({
  type: 'track_dangling',
  severity: 'warning',
  description: 'Track has unconnected end',
  items: [{ description: `Track [${track}] on F.Cu, length 1.0000 mm`, x, y }],
});
const report = (violations: V[], intrinsic: V[] = []): CheckReport => ({ ok: violations.length === 0, source: 'drc', violations, intrinsic });

describe('newFindings', () => {
  it('reports a finding the route added even when one of its type went away (review #545, finding 4)', () => {
    const before = report([dangling('SIG_A', 10, 10)]);
    const after = report([dangling('SIG_B', 20, 20)]);
    expect(newFindings(after, before)).toEqual(['track_dangling (1 vs 1)']);
  });

  it('is empty when every finding after routing was there before, in any order', () => {
    const a = dangling('SIG_A', 10, 10);
    const b = dangling('SIG_B', 20, 20);
    expect(newFindings(report([b, a]), report([a, b]))).toEqual([]);
    expect(newFindings(report([]), report([a, b]))).toEqual([]);
  });

  it('counts repeats: a second identical finding is a new one', () => {
    const a = dangling('SIG_A', 10, 10);
    expect(newFindings(report([a, a]), report([a]))).toEqual(['track_dangling (2 vs 1)']);
  });

  it('includes findings within one footprint, and names each type once, sorted', () => {
    const clearance: V = { type: 'clearance', severity: 'error', description: 'Clearance violation', items: [{ description: 'Pad 1 [GND] of U1' }, { description: 'Track [VCC] on F.Cu' }] };
    const after = report([clearance, dangling('SIG_B', 1, 2), dangling('SIG_C', 3, 4)], [{ ...clearance, type: 'hole_clearance' }]);
    expect(newFindings(after, report([]))).toEqual(['clearance (1 vs 0)', 'hole_clearance (1 vs 0)', 'track_dangling (2 vs 0)']);
  });
});

describe('newFindings for islands of pour', () => {
  const island = (zone: string, x: number, y: number): V => ({ type: 'isolated_copper', severity: 'warning', description: 'Isolated copper fill', items: [{ description: zone, x, y }] });
  it('matches islands by their zone, not their place, since a refill moves them', () => {
    const before = report([island('Zone [GND] on In1.Cu', 1, 1), island('Zone [GND] on In1.Cu', 2, 2), island('Zone [VCC] on B.Cu', 3, 3)]);
    // fewer islands, in new places: nothing added
    expect(newFindings(report([island('Zone [GND] on In1.Cu', 9, 9)]), before)).toEqual([]);
    // a zone that had none gains one: added
    expect(newFindings(report([island('Zone [GND] on F.Cu', 5, 5)]), before)).toEqual(['isolated_copper (1 vs 3)']);
    // a zone gains one more than it had: added
    expect(newFindings(report([island('Zone [VCC] on B.Cu', 1, 1), island('Zone [VCC] on B.Cu', 4, 4)]), before)).toEqual(['isolated_copper (2 vs 3)']);
  });
});

describe('dsnHash', () => {
  const dsn = (first: string, host: string): string =>
    `(pcb ${first}\n  (parser\n    (string_quote ")\n    (space_in_quoted_tokens on)\n    (host_cad "KiCad's Pcbnew")\n    (host_version "${host}")\n  )\n  (resolution um 10)\n)\n`;

  it('is the same across scratch paths and KiCad builds of one export (review #545, finding 1)', () => {
    const mac = dsn('"/var/folders/x/copperhead-route-abc/board.dsn"', '10.0.8');
    const ubuntu = dsn('"/tmp/copperhead-route-xyz/board.dsn"', '10.0.8~ubuntu26.04.1');
    const unquoted = dsn('/tmp/board.dsn', '10.0.4');
    expect(dsnHash(ubuntu)).toBe(dsnHash(mac));
    expect(dsnHash(unquoted)).toBe(dsnHash(mac));
  });

  it('still tells different routing input apart', () => {
    const a = dsn('"a.dsn"', '10.0.8');
    expect(dsnHash(a.replace('(resolution um 10)', '(resolution um 100)'))).not.toBe(dsnHash(a));
  });
});

describe('dsnDifferences (the DSN export test, #627)', () => {
  const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
  const fixture = (name: string): string => readFileSync(path.join(FIX, name), 'utf8');
  const current = fixture('placed.dsn');
  const v1008 = fixture('placed-kicad-10.0.8.dsn');

  it('treats exports of one board from different KiCad patch releases as the same', () => {
    expect(dsnDifferences(current, v1008)).toEqual([]);
  });

  it('ignores how KiCad draws a round-rect pad, within a micron of its extent, and the padstack name it derives', () => {
    // KiCad 10.0.8 wrote this pad inflated to ±280.533, under a radius-140.533 name; 10.0.9 writes ±280 and 140
    const padstack = (r: string, x: string, y: string): string =>
      `(pcb "a.dsn"\n  (parser\n    (string_quote ")\n    (host_version "10.0.8")\n  )\n  (library\n` +
      `    (image C (pin RoundRect[T]Pad_560.000000x620.000000_${r}_um_0.000000_0 1 -480 0))\n` +
      `    (padstack RoundRect[T]Pad_560.000000x620.000000_${r}_um_0.000000_0\n` +
      `      (shape (polygon F.Cu 0  -${x} 170  -269.836 223.78  ${x} ${y}  ${x} -${y}  -${x} -170)))\n  )\n)\n`;
    expect(dsnDifferences(padstack('140.000000', '280', '310'), padstack('140.533000', '280.533', '310.533'))).toEqual([]);
    expect(dsnDifferences(padstack('140.000000', '290', '310'), padstack('140.533000', '280.533', '310.533'))).not.toEqual([]);
  });

  it('still reports a change in what the export decides', () => {
    const cases: [string, string][] = [
      ['a net class rule', current.replace('(width 500)', '(width 450)')],
      ['a keepout strip', current.replace(/\(keepout "" \(polygon B\.Cu[^)]*\)\)\n/, '')],
      ['a placement', current.replace(/(\(place R1 )(-?\d+)/, (_, head: string, x: string) => `${head}${Number(x) + 5}`)],
      ['a pin location', current.replace(/( 1 -2475 1905\))/g, ' 1 -2475 1906)')],
      ['a pin number', current.replace(/( 1 -2475 1905\))/g, ' 9 -2475 1905)')],
      ['the resolution', current.replace('(resolution um 10)', '(resolution um 100)')],
    ];
    for (const [what, changed] of cases) {
      expect(changed, what).not.toBe(current);
      expect(dsnDifferences(changed, current), what).not.toEqual([]);
    }
  });

  it('ignores the scratch path and the KiCad build string, as dsnHash does', () => {
    const moved = current.replace(/^\(pcb "[^"]*"/, '(pcb "/tmp/copperhead-route-xyz/board.dsn"').replace(/\(host_version "[^"]*"\)/, '(host_version "10.0.9-10.0.9~ubuntu24.04.1")');
    expect(moved).not.toBe(current);
    expect(dsnDifferences(moved, current)).toEqual([]);
  });
});

describe('describeFills (design D4, review #545)', () => {
  it('is silent when the pours were refilled around the route', () => {
    expect(describeFills({ fillsRefreshed: true })).toBe('');
  });

  it('says why the pours could not be refilled, and what to do', () => {
    const s = describeFills({ fillsRefreshed: false, fillsNotRefreshed: 'kicad-cli 8 has no --refill-zones' });
    expect(s).toContain('the pours could not be refilled around the route (kicad-cli 8 has no --refill-zones)');
    expect(s).toContain('refill them in KiCad and run DRC before relying on it');
  });

  it('still warns when no reason was carried', () => {
    expect(describeFills({ fillsRefreshed: false })).toContain('could not be refilled around the route (unavailable here)');
  });
});

describe('placementAdded (#590, review of #591)', () => {
  const v = (type: string, x: number, y: number) => ({ severity: 'error', type, description: type, items: [{ description: `Pad 1 of J1`, x, y }] });
  const drc = (violations: ReturnType<typeof v>[], intrinsic: ReturnType<typeof v>[] = []): CheckReport => ({ ok: !violations.length, source: 'drc', violations, intrinsic, unrouted: 4 });

  it('does not count a library footprint\'s own findings, which move with it', () => {
    // J1's internal hole clearance, before and after J1 moved
    expect(placementAdded(drc([], [v('hole_clearance', 110, 105)]), drc([], [v('hole_clearance', 104, 101)]))).toEqual([]);
  });

  it('counts what the placement added, silkscreen aside', () => {
    const start = drc([v('silk_overlap', 1, 1)]);
    expect(placementAdded(drc([v('silk_overlap', 1, 1), v('silk_overlap', 2, 2), v('courtyards_overlap', 3, 3)], [v('hole_clearance', 9, 9)]), start)).toEqual(['courtyards_overlap (1 vs 0)']);
  });

  it('never counts a finding the board had at the start', () => {
    expect(placementAdded(drc([v('clearance', 5, 5)]), drc([v('clearance', 5, 5)]))).toEqual([]);
  });
});
