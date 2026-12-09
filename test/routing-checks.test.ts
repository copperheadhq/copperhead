// What routeBoard compares (design D2, D9): the DRC findings a route adds,
// matched item by item, and the DSN identity, the same for the same routing
// input on every machine. Also the stale-fills sentence every caller reports (D4).
import { describe, expect, it } from 'vitest';
import { describeFills, dsnHash, newFindings } from '../src/routing-engine/route.js';
import type { CheckReport } from '../src/kicad/report.js';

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
