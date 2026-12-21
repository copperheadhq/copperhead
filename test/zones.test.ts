import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  boardResaveSupported,
  hasBoardResaveFlag,
  hasZoneRefillFlags,
  refillAndSave,
  resetKicadCliCache,
  resolveKicadCli,
  runDrc,
  zoneRefillSupported,
} from '../src/kicad/cli.js';
import { kicadCliPath, refillPython } from '../src/kicad/python.js';
import type { CheckReport } from '../src/kicad/report.js';
import {
  assignZoneIds,
  boardVersion,
  fillMismatches,
  fillSensitive,
  hasPours,
  listZones,
  refreshZoneFills,
  spliceRegressions,
  spliceZoneFills,
  unfilledZones,
  verifySplice,
  ZoneFillError,
  type RefilledCopy,
  ZoneRefillUnavailableError,
  type ZoneFillRefresh,
} from '../src/kicad/zones.js';

/**
 * Copper pour fills (change refill-zone-fills, AC-22.1 to AC-22.7). The
 * fixtures are a KiCad 8-format board with GND pours on F.Cu and B.Cu beside
 * a project whose default clearance (0.8 mm) is wider than the zones' own
 * (0.5 mm), so only a fill computed with the project's rules passes DRC.
 * `unfilled` has outlines only (the F.Cu zone lacks filled_areas_thickness,
 * the B.Cu zone lacks a uuid); `fresh` is `unfilled` after one refresh;
 * `stale` is `fresh` with J2 moved into the pour without a refill.
 */
const ZONES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'zones');
const fixture = (name: string): Promise<string> => readFile(path.join(ZONES, `${name}.kicad_pcb`), 'utf8');
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

const dirs: string[] = [];
/** A scratch project holding the board as zones.kicad_pcb, beside the fixture's rules unless `withRules` is false. */
async function project(boardText: string, withRules = true): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-zones-test-'));
  dirs.push(dir);
  if (withRules) await copyFile(path.join(ZONES, 'zones.kicad_pro'), path.join(dir, 'zones.kicad_pro'));
  const board = path.join(dir, 'zones.kicad_pcb');
  await writeFile(board, boardText, 'utf8');
  return board;
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

/** KiCad's own refill of `boardText`, made in a scratch project beside the fixture's rules. */
async function kicadRefill(boardText: string): Promise<{ scratch: string } & RefilledCopy> {
  const scratch = await project(boardText);
  const report = await refillAndSave(scratch);
  return { scratch, text: await readFile(scratch, 'utf8'), report };
}

/**
 * The board's F.Cu and B.Cu gerbers, each as its file name and content,
 * without the comment and attribute lines that carry the date and KiCad's
 * version. `extra` goes to kicad-cli (`--check-zones`).
 */
async function copperGerbers(board: string, extra: string[] = []): Promise<string[]> {
  const out = path.join(path.dirname(board), `gerbers-${extra.join('')}`);
  await mkdir(out, { recursive: true });
  await execa(resolveKicadCli(), [
    'pcb', 'export', 'gerbers', ...extra, '--no-x2', '--no-netlist', '--layers', 'F.Cu,B.Cu',
    '--output', `${out}${path.sep}`, board,
  ]);
  const names = (await readdir(out)).filter((n) => !n.endsWith('.gbrjob')).sort();
  expect(names).toHaveLength(2);
  return Promise.all(
    names.map(async (n) => {
      const lines = (await readFile(path.join(out, n), 'utf8')).split(/\r?\n/);
      return `${n}\n${lines.filter((l) => !/^(G04|%TF|%TA|%TD)/.test(l)).join('\n')}`;
    }),
  );
}

/** The text with every zone replaced by a placeholder: what a refresh must leave byte-identical. */
function outsideZones(text: string): string {
  let out = text;
  for (const z of [...listZones(text)].reverse()) out = out.slice(0, z.span.start) + '<zone>' + out.slice(z.span.end);
  return out;
}

const ID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ID_B = 'bbbbbbbb-0000-4000-8000-000000000002';

/** A KiCad 8-style board (two-space indent) around `body`. */
const v8 = (body: string, version = 20240108): string =>
  `(kicad_pcb\n  (version ${version})\n  (generator "pcbnew")\n  (net 0 "")\n  (net 1 "GND")\n${body}\n)\n`;
/** A KiCad 8-style unfilled zone; `fills` go after the outline. */
const zone8 = (id: string | null, opts: { fills?: string; fill?: string; layer?: string } = {}): string =>
  `  (zone (net 1) (net_name "GND") (layer "${opts.layer ?? 'F.Cu'}")${id ? ` (uuid "${id}")` : ''} (hatch edge 0.5)\n` +
  `    (min_thickness 0.25)\n` +
  (opts.fill ?? `    (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))\n`) +
  `    (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10)))${opts.fills ?? ''}\n` +
  `  )`;
/** A KiCad 10-style board (tabs), as kicad-cli saves a refilled copy. */
const v10 = (body: string, version = 20260206): string => `(kicad_pcb\n\t(version ${version})\n\t(generator "pcbnew")\n${body}\n)\n`;
const FILL10 = (x = 1): string =>
  `\t\t(filled_polygon\n\t\t\t(layer "F.Cu")\n\t\t\t(pts\n\t\t\t\t(xy ${x} 1) (xy 9 1) (xy 9 9)\n\t\t\t)\n\t\t)\n`;
const zone10 = (id: string, fills = FILL10(), extra = ''): string =>
  `\t(zone\n\t\t(net "GND")\n\t\t(layer "F.Cu")\n\t\t(uuid "${id}")\n\t\t(min_thickness 0.25)\n${extra}` +
  `\t\t(fill yes\n\t\t\t(thermal_gap 0.5)\n\t\t)\n\t\t(polygon\n\t\t\t(pts\n\t\t\t\t(xy 0 0) (xy 10 0) (xy 10 10)\n\t\t\t)\n\t\t)\n${fills}\t)`;
/** The KiCad 8 rendering of FILL10, as the splice should write it into a KiCad 8 zone. */
const FILL8 = (x = 1): string =>
  `\n    (filled_polygon\n      (layer "F.Cu")\n      (pts\n        (xy ${x} 1) (xy 9 1) (xy 9 9)\n      )\n    )`;

describe('zone listing', () => {
  it('finds board and footprint zones, keyed by id, and tells pours from rule areas', () => {
    const text = v8(
      zone8(ID_A) +
        '\n  (zone (net 0) (net_name "") (layer "F.Cu") (uuid "cccccccc-0000-4000-8000-000000000003") (name "keep (out)")\n' +
        '    (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))\n' +
        '    (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1)))\n  )\n' +
        '  (footprint "x:Mod" (layer "F.Cu") (uuid "dddddddd-0000-4000-8000-000000000004")\n' +
        '    (property "Reference" "U1" (at 0 0 0) (layer "F.SilkS"))\n' +
        '    (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "eeeeeeee-0000-4000-8000-000000000005")\n' +
        '      (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))\n' +
        '      (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1)))\n    )\n  )',
    );
    const zones = listZones(text);
    expect(zones.map((z) => z.key)).toEqual([
      ID_A,
      'cccccccc-0000-4000-8000-000000000003',
      'dddddddd-0000-4000-8000-000000000004/eeeeeeee-0000-4000-8000-000000000005',
    ]);
    expect(zones.map((z) => z.fillable)).toEqual([true, false, false]);
    expect(zones[0]!.label).toBe('the GND zone on F.Cu (aaaaaaaa)');
    expect(zones[2]!.label).toBe("U1's zone on F.Cu, B.Cu (eeeeeeee)");
  });

  it('reads KiCad 10 net syntax and names a zone with no id', () => {
    expect(listZones(v10(zone10(ID_A)))[0]!.label).toBe('the GND zone on F.Cu (aaaaaaaa)');
    expect(listZones(v8(zone8(null)))[0]).toMatchObject({ key: null, label: 'the GND zone on F.Cu (no uuid)' });
  });

  it('reports pours with no fill, and only those', () => {
    const text = v8(`${zone8(ID_A)}\n${zone8(ID_B, { fills: FILL8() })}`);
    expect(unfilledZones(text).map((z) => z.key)).toEqual([ID_A]);
  });

  it('counts a pour marked filled with no fill data only when the run drew or changed it', () => {
    const yesEmpty = zone8(ID_B, { fill: '    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))\n' });
    const board = v8(`${zone8(ID_A, { fills: FILL8() })}\n${yesEmpty}`);
    // KiCad filled it to nothing: no run to compare with, or the run found it so
    expect(unfilledZones(board)).toEqual([]);
    expect(unfilledZones(board, board)).toEqual([]);
    // the run drew it with the flag, or there was no board when the run started
    expect(unfilledZones(board, v8(zone8(ID_A, { fills: FILL8() }))).map((z) => z.key)).toEqual([ID_B]);
    expect(unfilledZones(board, null).map((z) => z.key)).toEqual([ID_B]);
    // a pour never filled counts either way
    expect(unfilledZones(v8(zone8(ID_A)), v8(zone8(ID_A))).map((z) => z.key)).toEqual([ID_A]);
  });

  it('names a net with escaped quotes in full', () => {
    const text = v8(zone8(ID_A).replace('(net_name "GND")', '(net_name "Ω-rail (\\"x\\")")'));
    expect(listZones(text)[0]!.label).toBe('the Ω-rail ("x") zone on F.Cu (aaaaaaaa)');
  });

  it('reads the board format version', () => {
    expect(boardVersion(v8(''))).toBe(20240108);
    expect(boardVersion(v10(''))).toBe(20260206);
    expect(boardVersion('(kicad_pcb)')).toBe(0);
  });
});

describe('zone ids (AC-22.5)', () => {
  it('leaves a board whose zones all have unique ids unchanged', () => {
    const text = v8(`${zone8(ID_A)}\n${zone8(ID_B)}`);
    expect(assignZoneIds(text)).toBe(text);
  });

  it('gives a zone with no id the same uuid every time, after its layer', () => {
    const text = v8(zone8(null));
    const once = assignZoneIds(text);
    expect(assignZoneIds(text)).toBe(once);
    expect(once).toMatch(/\(layer "F\.Cu"\) \(uuid "[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"\) \(hatch/);
    expect(assignZoneIds(once)).toBe(once);
  });

  it('replaces the second of two repeated ids and keeps the first', () => {
    const text = v8(`${zone8(ID_A)}\n${zone8(ID_A, { layer: 'B.Cu' })}`);
    const keys = listZones(assignZoneIds(text)).map((z) => z.key);
    expect(keys[0]).toBe(ID_A);
    expect(keys[1]).not.toBe(ID_A);
    expect(new Set(keys).size).toBe(2);
  });

  it('gives a footprint that holds a zone and has no id, or a repeated one, the same uuid every time', () => {
    const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;
    const fp = (ref: string, id: string, zone: boolean): string =>
      `  (footprint "x:Mod" (layer "F.Cu")${id ? ` (uuid "${id}")` : ''}\n` +
      `    (property "Reference" "${ref}" (at 0 0 0) (layer "F.SilkS"))\n` +
      (zone ? `    (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "${ID_B}") (hatch edge 0.5)\n      (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1)))\n    )\n` : '') +
      '  )';
    const text = v8(`${zone8(ID_A)}\n${fp('U1', '', true)}`);
    const once = assignZoneIds(text);
    expect(once).toMatch(new RegExp(`\\(footprint "x:Mod" \\(layer "F\\.Cu"\\) \\(uuid "${UUID.source}"\\)\\n`));
    expect(assignZoneIds(text)).toBe(once);
    expect(assignZoneIds(once)).toBe(once);
    expect(listZones(once)[1]!.key).toMatch(new RegExp(`^${UUID.source}/${ID_B}$`));
    // the second footprint repeats the first one's id: KiCad would give it a random one
    const repeated = v8(`${fp('U1', ID_A, false)}\n${fp('U2', ID_A, true)}`);
    const fixed = listZones(assignZoneIds(repeated))[0]!.key!;
    expect(fixed).toMatch(new RegExp(`^${UUID.source}/${ID_B}$`));
    expect(fixed.startsWith(ID_A)).toBe(false);
    // a footprint without a zone is left as it is
    const plain = v8(fp('R1', '', false));
    expect(assignZoneIds(plain)).toBe(plain);
  });

  it('matches ids as KiCad keeps them, and gives an id KiCad would replace a uuid of its own', () => {
    // KiCad lowers a uuid's case and expands a KiCad 5 tstamp when it loads a board,
    // and gives any other id a random uuid, which no refilled copy could match
    const upper = 'AAAAAAAA-0000-4000-8000-000000000001';
    const text = v8(
      `${zone8(upper)}\n${zone8(null, { layer: 'B.Cu' }).replace('(hatch', '(tstamp 5E1A2B3C) (hatch')}\n` +
        zone8('gnd-top-pour', { layer: 'In1.Cu' }),
    );
    const zones = listZones(text);
    expect(zones.map((z) => z.key)).toEqual([ID_A, '00000000-0000-0000-0000-00005e1a2b3c', null]);
    expect(zones[2]!.label).toContain('(gnd-top-');
    const fixed = assignZoneIds(text);
    expect(fixed).toContain(`(uuid "${upper}")`);
    expect(fixed).toContain('(tstamp 5E1A2B3C)');
    expect(fixed).not.toContain('gnd-top-pour');
    expect(listZones(fixed)[2]!.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(assignZoneIds(fixed)).toBe(fixed);
  });

  it('uses tstamp in a KiCad 6/7 file', () => {
    const text = v8(zone8(null).replace('(hatch', '(hatch').replace(/\(uuid "[^"]*"\) /, ''), 20221018).replace(
      '(generator "pcbnew")',
      '(generator "pcbnew")\n  (gr_line (start 0 0) (end 1 1) (layer "Edge.Cuts") (width 0.1) (tstamp 11111111-0000-4000-8000-000000000000))',
    );
    expect(assignZoneIds(text)).toMatch(/\(layer "F\.Cu"\) \(tstamp [0-9a-f-]{36}\) \(hatch/);
  });
});

describe('fill splice', () => {
  it('fills a KiCad 8 pour from a KiCad 10 refill, changing only fill data and its flags (AC-22.1)', () => {
    const original = v8(`${zone8(ID_A)}\n${zone8(ID_B)}`);
    const refilled = v10(`${zone10(ID_A)}\n${zone10(ID_B, FILL10(2))}`);
    const { text, changed } = spliceZoneFills(original, refilled);
    const filled = (id: string, x: number): string =>
      `  (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "${id}") (hatch edge 0.5)\n` +
      `    (min_thickness 0.25) (filled_areas_thickness no)\n` +
      `    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))\n` +
      `    (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10)))${FILL8(x)}\n` +
      `  )`;
    expect(text).toBe(v8(`${filled(ID_A, 1)}\n${filled(ID_B, 2)}`));
    expect(changed).toEqual(['the GND zone on F.Cu (aaaaaaaa)', 'the GND zone on F.Cu (bbbbbbbb)']);
  });

  it('replaces every old fill block with the new ones, leaving no blank lines', () => {
    const old = FILL8(5) + FILL8(6);
    const original = v8(zone8(ID_A, { fill: `    (fill yes (thermal_gap 0.5))\n`, fills: old }));
    const { text } = spliceZoneFills(original, v10(zone10(ID_A)));
    expect(text).toContain(`(xy 10 10)))${FILL8(1)}\n  )`);
    expect(text).not.toContain('(xy 5 1)');
    expect(text).not.toContain('(xy 6 1)');
    expect(text).not.toMatch(/\n[ \t]*\n/);
  });

  it('returns the text unchanged when the fill is already current', () => {
    const original = v8(zone8(ID_A, { fill: `    (fill yes (thermal_gap 0.5))\n`, fills: FILL8() })).replace(
      '(min_thickness 0.25)',
      '(min_thickness 0.25) (filled_areas_thickness no)',
    );
    expect(spliceZoneFills(original, v10(zone10(ID_A)))).toEqual({ text: original, changed: [] });
  });

  it('keeps CRLF line endings', () => {
    const original = v8(zone8(ID_A)).replace(/\n/g, '\r\n');
    const { text } = spliceZoneFills(original, v10(zone10(ID_A)));
    expect(text).toContain('(filled_polygon');
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('adds no thickness token when the original is the refill format and neither carries it', () => {
    const original = v10(zone10(ID_A, '').replace('(fill yes', '(fill'));
    const { text } = spliceZoneFills(original, v10(zone10(ID_A)));
    expect(text).not.toContain('filled_areas_thickness');
    expect(text).toContain('\t\t(fill yes\n');
    expect(text).toContain(`\t\t)\n${FILL10()}\t)`);
  });

  it('adds the thickness token when the refilled zone carries it, same format (AC-22.3)', () => {
    const refilled = v10(zone10(ID_A, FILL10(), '\t\t(filled_areas_thickness no)\n'), 20240108);
    const { text } = spliceZoneFills(v8(zone8(ID_A)), refilled);
    expect(text).toContain('(min_thickness 0.25) (filled_areas_thickness no)');
  });

  it('turns a legacy thickness flag off in an older format', () => {
    const original = v8(zone8(ID_A)).replace('(min_thickness 0.25)', '(min_thickness 0.25) (filled_areas_thickness yes)');
    const { text } = spliceZoneFills(original, v10(zone10(ID_A)));
    expect(text).toContain('(min_thickness 0.25) (filled_areas_thickness no)');
    expect(text).not.toContain('thickness yes');
  });

  it('writes a fill flag into a zone that has no fill settings at all', () => {
    const original = v8(zone8(ID_A, { fill: '' }).replace('    (min_thickness 0.25)\n', ''));
    const { text } = spliceZoneFills(original, v10(zone10(ID_A)));
    expect(text).toContain('(hatch edge 0.5)\n    (fill yes)\n    (filled_areas_thickness no)\n    (polygon');
  });

  it('leaves rule areas alone', () => {
    const keepout =
      `  (zone (net 0) (net_name "") (layer "F.Cu") (uuid "${ID_B}")\n` +
      '    (keepout (tracks not_allowed))\n    (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1)))\n  )';
    const original = v8(`${zone8(ID_A)}\n${keepout}`);
    const refilled = v10(`${zone10(ID_A)}\n\t(zone\n\t\t(uuid "${ID_B}")\n\t\t(keepout\n\t\t\t(tracks not_allowed)\n\t\t)\n\t)`);
    const { text, changed } = spliceZoneFills(original, refilled);
    expect(text).toContain(keepout);
    expect(changed).toHaveLength(1);
  });

  it('refuses a zone KiCad dropped, naming it', () => {
    expect(() => spliceZoneFills(v8(`${zone8(ID_A)}\n${zone8(ID_B)}`), v10(zone10(ID_A)))).toThrow(
      /KiCad dropped the GND zone on F\.Cu \(bbbbbbbb\)/,
    );
  });

  it('leaves teardrops to KiCad: not a pour, and no match needed when KiCad 10 drops them on load', () => {
    const teardrop = (attr: boolean): string =>
      `  (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "${ID_B}") (name "$teardrop_padvia$")\n` +
      (attr ? '    (attr (teardrop (type padvia)))\n' : '') +
      '    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))\n' +
      `    (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1)))${FILL8()}\n  )`;
    for (const attr of [true, false]) {
      const board = v8(`${zone8(ID_A)}\n${teardrop(attr)}`);
      expect(listZones(board).map((z) => z.fillable)).toEqual([true, false]);
      const { text, changed } = spliceZoneFills(board, v10(zone10(ID_A)));
      expect(changed).toEqual(['the GND zone on F.Cu (aaaaaaaa)']);
      expect(text).toContain(teardrop(attr));
    }
    expect(hasPours(v8(teardrop(true)))).toBe(false);
  });

  it('needs no match for a rule area, which holds no fill', () => {
    const keepout = `  (zone (net 0) (net_name "") (layer "F.Cu") (uuid "${ID_B}")\n    (keepout (tracks not_allowed))\n    (polygon (pts (xy 0 0) (xy 1 0)))\n  )`;
    expect(spliceZoneFills(v8(`${zone8(ID_A)}\n${keepout}`), v10(zone10(ID_A))).changed).toHaveLength(1);
  });

  it('refuses a zone with no id', () => {
    expect(() => spliceZoneFills(v8(zone8(null)), v10(zone10(ID_A)))).toThrow(ZoneFillError);
  });
});

describe('splice check (AC-22.6)', () => {
  it('names each pour KiCad reads back with a different fill', () => {
    const refilled = v10(`${zone10(ID_A)}\n${zone10(ID_B, FILL10(2))}`);
    expect(fillMismatches(refilled, refilled)).toEqual([]);
    expect(fillMismatches(refilled, refilled.replace(/\t/g, '  '))).toEqual([]);
    expect(fillMismatches(refilled, v10(`${zone10(ID_A, FILL10(3))}\n${zone10(ID_B, FILL10(2))}`))).toEqual([
      'the GND zone on F.Cu (aaaaaaaa)',
    ]);
    expect(fillMismatches(refilled, refilled.replace('(fill yes', '(fill'))).toEqual(['the GND zone on F.Cu (aaaaaaaa)']);
    expect(fillMismatches(refilled, v10(zone10(ID_A)))).toEqual(['the GND zone on F.Cu (bbbbbbbb)']);
  });

  const report = (types: string[], unrouted = 0): CheckReport => ({
    ok: types.length === 0,
    source: 'drc',
    violations: types.map((type) => ({ severity: 'error', type, description: type, items: [] })),
    unrouted,
  });

  it("counts a footprint's own findings alike whether a DRC excused them or not, and never the run's own", () => {
    const v = (type: string): CheckReport['violations'][number] => ({ severity: 'error', type, description: type, items: [] });
    // in place the library vouches for the footprint, so its hole clearance is intrinsic;
    // the scratch copy cannot find the library, so the same finding is a violation there
    const inPlace: CheckReport = { ok: false, source: 'drc', violations: [v('clearance')], intrinsic: [v('hole_clearance')], unrouted: 0 };
    const scratch: CheckReport = {
      ok: false,
      source: 'drc',
      violations: [v('lib_footprint_issues'), v('hole_clearance')],
      intrinsic: [],
      unrouted: 0,
    };
    expect(fillSensitive(inPlace) - fillSensitive(scratch)).toBe(1);
    expect(fillSensitive({ ...inPlace, violations: [...inPlace.violations, v('unrouted_increase')] })).toBe(2);
  });

  it('without a resave, passes a splice whose DRC is no worse than KiCad, and names each type that is worse', () => {
    expect(spliceRegressions(report(['clearance']), report(['clearance']))).toEqual([]);
    expect(spliceRegressions(report([]), report(['clearance']))).toEqual([]);
    expect(spliceRegressions(report(['clearance', 'clearance', 'shorting_items']), report(['clearance']))).toEqual([
      'clearance (2 vs 1)',
      'shorting_items (1 vs 0)',
    ]);
    expect(spliceRegressions(report([], 2), report([], 1))).toEqual(['unconnected items (2 vs 1)']);
  });
});

// each case runs kicad-cli DRC two to five times: well inside a minute alone,
// but the full suite runs files in parallel, as board-populate's DRC tests allow for
describe('zone fill refresh with kicad-cli', { timeout: 180_000 }, () => {
  let unfilled: string;
  let refreshed: ZoneFillRefresh;
  let board: string;

  beforeAll(async () => {
    unfilled = await fixture('unfilled');
    board = await project(unfilled);
    refreshed = await refreshZoneFills(board);
  }, 120_000);

  it('this kicad-cli can refill zones (AC-22.7)', async () => {
    expect(await zoneRefillSupported()).toBe(true);
  });

  it('the fixtures: fresh passes DRC beside the project, stale fails on the old fill', async () => {
    expect((await runDrc(await project(await fixture('fresh')))).ok).toBe(true);
    const stale = await runDrc(await project(await fixture('stale')));
    expect(stale.ok).toBe(false);
    expect(stale.violations.map((v) => v.type)).toContain('clearance');
  });

  it('fills both pours, changes nothing outside them, and never writes the board (AC-22.1)', async () => {
    expect(refreshed.changed).toBe(true);
    expect(refreshed.zones).toHaveLength(2);
    expect(unfilledZones(refreshed.text)).toEqual([]);
    expect(listZones(refreshed.text).every((z) => z.fills.length > 0)).toBe(true);
    expect(outsideZones(refreshed.text)).toBe(outsideZones(unfilled));
    expect(refreshed.text.slice(0, 80)).toBe(unfilled.slice(0, 80));
    expect(sha(await readFile(board, 'utf8'))).toBe(sha(unfilled));
    expect(refreshed.report?.unrouted).toBe(0);
  });

  it('refreshes a tab-indented board, as KiCad 8 to 10 write them, in its own indentation (AC-22.1, AC-22.4)', async () => {
    const tabbed = unfilled.replace(/^(?: {2})+/gm, (s) => '\t'.repeat(s.length / 2));
    expect(tabbed).not.toMatch(/^ /m);
    const r = await refreshZoneFills(await project(tabbed));
    expect(unfilledZones(r.text)).toEqual([]);
    expect(outsideZones(r.text)).toBe(outsideZones(tabbed));
    expect(r.text).toMatch(/\n\t\t\(filled_polygon\n\t\t\t\(layer "F\.Cu"\)/);
    expect(r.text).not.toMatch(/^ +\(/m);
    expect((await runDrc(await project(r.text))).ok).toBe(true);
    expect((await refreshZoneFills(await project(r.text))).changed).toBe(false);
  });

  it('fills with the project rules, which a fill made without them breaks (AC-22.2)', async () => {
    const inPlace = await runDrc(await project(refreshed.text));
    expect(inPlace.ok).toBe(true);
    expect(inPlace.unrouted).toBe(0);
    // the control: the same board filled with no project file beside it uses
    // KiCad's default clearance, and fails the project's 0.8 mm
    const ruleless = await refreshZoneFills(await project(unfilled, false));
    const checked = await runDrc(await project(ruleless.text));
    expect(checked.violations.filter((v) => v.type === 'clearance').length).toBeGreaterThan(0);
  });

  it("gives the hand-written zone KiCad's thickness setting, so its fill is not inflated (AC-22.3)", () => {
    const fcu = listZones(refreshed.text)[0]!;
    expect(refreshed.text.slice(fcu.span.start, fcu.span.end)).toContain('(min_thickness 0.25) (filled_areas_thickness no)');
  });

  it('is stable: a second refresh changes nothing, and the new id is the same every time (AC-22.4, AC-22.5)', async () => {
    const again = await refreshZoneFills(board, refreshed.text);
    expect(again.changed).toBe(false);
    expect(again.text).toBe(refreshed.text);
    expect(refreshed.idsAssigned).toBe(true);
    // the committed fixture, ids and all, with its fills as this KiCad computes
    // them: KiCad builds can round a fill coordinate a nanometre apart
    expect(refreshed.text).toBe((await refreshZoneFills(board, await fixture('fresh'))).text);
  });

  /** The refreshed board with the F.Cu zone's thickness token removed: KiCad 8 reads its fill as legacy and inflates it. */
  const legacyRead = async (): Promise<string> => {
    const fresh = refreshed.text;
    const legacy = fresh.replace('(min_thickness 0.25) (filled_areas_thickness no)', '(min_thickness 0.25)');
    expect(legacy).not.toBe(fresh);
    return legacy;
  };

  it('refuses a splice KiCad reads back differently, naming the pour: here a fill read as legacy (AC-22.6)', async () => {
    const { scratch, ...kicads } = await kicadRefill(refreshed.text);
    expect(await boardResaveSupported()).toBe(true);
    const err = await verifySplice(scratch, await legacyRead(), kicads).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZoneFillError);
    expect((err as Error).message).toMatch(
      /do not match KiCad's own refill: KiCad reads back a different fill for the GND zone on F\.Cu \(3c3c3c3c\);/,
    );
    expect((err as Error).message).not.toContain('B.Cu');
    // the same check passes the splice the refresh made
    await expect(verifySplice(scratch, refreshed.text, kicads)).resolves.toBeUndefined();
  });

  it('plots the same copper as KiCad’s own refill, which a legacy-read fill does not', async () => {
    const ours = await copperGerbers(await project(refreshed.text));
    const { scratch } = await kicadRefill(unfilled);
    expect(ours).toEqual(await copperGerbers(scratch));
    // KiCad refilling in memory for the plot, beside the same rules
    expect(ours).toEqual(await copperGerbers(await project(unfilled), ['--check-zones']));
    // and the comparison can fail: no pour at all, or an inflated one
    expect(await copperGerbers(await project(unfilled))).not.toEqual(ours);
    expect(await copperGerbers(await project(await legacyRead()))).not.toEqual(ours);
  });

  it.skipIf(process.platform === 'win32')('falls back to comparing DRC when kicad-cli cannot resave a board', async () => {
    const { scratch, ...kicads } = await kicadRefill(refreshed.text);
    const real = resolveKicadCli();
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-zones-wrap-'));
    dirs.push(dir);
    const log = path.join(dir, 'calls.log');
    const bin = path.join(dir, 'kicad-cli');
    await writeFile(
      bin,
      `#!/bin/sh\necho "$@" >> "${log}"\n` +
        `if [ "$1 $2" = "pcb upgrade" ]; then echo "unknown command: upgrade" >&2; exit 1; fi\nexec "${real}" "$@"\n`,
      'utf8',
    );
    await chmod(bin, 0o755);
    const saved = process.env.COPPERHEAD_KICAD_CLI;
    process.env.COPPERHEAD_KICAD_CLI = bin;
    resetKicadCliCache();
    try {
      expect(await boardResaveSupported()).toBe(false);
      await expect(verifySplice(scratch, await legacyRead(), kicads)).rejects.toThrow(
        /do not match KiCad's own refill: the spliced board has more DRC findings \(.*clearance/,
      );
      expect(await readFile(log, 'utf8')).not.toContain('upgrade --force');
    } finally {
      if (saved === undefined) delete process.env.COPPERHEAD_KICAD_CLI;
      else process.env.COPPERHEAD_KICAD_CLI = saved;
      resetKicadCliCache();
    }
  });

  it('refreshes a stale pour so the moved part passes', async () => {
    const stale = await fixture('stale');
    const r = await refreshZoneFills(await project(stale));
    expect(r.changed).toBe(true);
    expect(r.idsAssigned).toBe(false);
    expect(outsideZones(r.text)).toBe(outsideZones(stale));
    expect((await runDrc(await project(r.text))).ok).toBe(true);
  });

  it('refreshes a pour inside a footprint that has no id, which KiCad would give a random one', async () => {
    const j2 = '    (uuid "2b2b2b2b-0000-4000-8000-000000000002")\n';
    const pad = '(uuid "2b2b2b2b-0000-4000-8000-000000000024"))\n';
    const pour =
      '    (zone (net 1) (net_name "GND") (layer "B.Cu") (hatch edge 0.5)\n' +
      '      (connect_pads (clearance 0.5))\n      (min_thickness 0.25) (filled_areas_thickness no)\n' +
      '      (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))\n' +
      '      (polygon (pts (xy 121 114) (xy 129 114) (xy 129 118) (xy 121 118)))\n    )\n';
    expect(unfilled.split(j2)).toHaveLength(2);
    expect(unfilled.split(pad)).toHaveLength(2);
    const withPour = unfilled.replace(j2, '').replace(pad, `${pad}${pour}`);
    const r = await refreshZoneFills(await project(withPour));
    expect(r.idsAssigned).toBe(true);
    const inJ2 = listZones(r.text).find((z) => z.label.startsWith("J2's"))!;
    expect(inJ2.key).toMatch(/^[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    const again = await refreshZoneFills(await project(r.text));
    expect(again.changed).toBe(false);
  });

  it('fills pours whose ids KiCad rewrites on load: upper case, a KiCad 5 tstamp, and an invented one', async () => {
    const top = '(uuid "3c3c3c3c-0000-4000-8000-000000000001")';
    const bottom = '(layer "B.Cu") (hatch';
    expect(unfilled.split(top)).toHaveLength(2);
    expect(unfilled.split(bottom)).toHaveLength(2);
    for (const [topId, bottomId] of [
      ['(uuid "3C3C3C3C-0000-4000-8000-000000000001")', '(uuid "gnd-bottom-pour")'],
      ['(tstamp 5E1A2B3C)', '(uuid "4d4d4d4d-0000-4000-8000-000000000001")'],
    ]) {
      const odd = unfilled.replace(top, topId!).replace(bottom, `(layer "B.Cu") ${bottomId} (hatch`);
      const r = await refreshZoneFills(await project(odd));
      expect(unfilledZones(r.text)).toEqual([]);
      expect(r.text).toContain(topId);
      expect(r.idsAssigned).toBe(bottomId!.includes('gnd-bottom-pour'));
      expect((await refreshZoneFills(await project(r.text))).changed).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a refill kicad-cli could not save, rather than call the old fills current', async () => {
    const real = resolveKicadCli();
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-zones-nosave-'));
    dirs.push(dir);
    const bin = path.join(dir, 'kicad-cli');
    // the real kicad-cli, except that a refill's save fails as kicad-cli reports it:
    // the DRC report is written, the board keeps its old fills, and the exit code is 4
    await writeFile(
      bin,
      '#!/bin/sh\nsave=0\n' +
        'for a in "$@"; do shift; if [ "$a" = "--save-board" ]; then save=1; else set -- "$@" "$a"; fi; done\n' +
        `"${real}" "$@"\ns=$?\n` +
        'if [ $save = 1 ]; then echo "Failed to save board." >&2; exit 4; fi\nexit $s\n',
      'utf8',
    );
    await chmod(bin, 0o755);
    const saved = process.env.COPPERHEAD_KICAD_CLI;
    process.env.COPPERHEAD_KICAD_CLI = bin;
    resetKicadCliCache();
    try {
      await expect(refreshZoneFills(await project(unfilled))).rejects.toThrow(/failed \(exit 4\):[\s\S]*Failed to save board/);
    } finally {
      if (saved === undefined) delete process.env.COPPERHEAD_KICAD_CLI;
      else process.env.COPPERHEAD_KICAD_CLI = saved;
      resetKicadCliCache();
    }
  });

  it('refuses a board that stores teardrops as zones, whose refill would cut into them, and runs no refill', async () => {
    const teardrop =
      '  (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "7e7e7e7e-0000-4000-8000-000000000001") (name "$teardrop_padvia$") (hatch full 0.1)\n' +
      '    (priority 30001)\n    (attr (teardrop (type padvia)))\n    (connect_pads yes (clearance 0))\n' +
      '    (min_thickness 0.0254) (filled_areas_thickness no)\n    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))\n' +
      '    (polygon (pts (xy 112.54 110.5) (xy 112.84 111.5) (xy 112.24 111.5)))\n  )\n';
    const anchor = '    (uuid "1a1a1a1a-0000-4000-8000-000000000001")\n  )\n';
    expect(unfilled.split(anchor)).toHaveLength(2);
    const board = await project(unfilled.replace(anchor, `${anchor}${teardrop}`));
    const before = await readFile(board, 'utf8');
    const err = await refreshZoneFills(board).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZoneRefillUnavailableError);
    expect((err as Error).message).toMatch(/stores its teardrops as zones.*would not keep clear of the teardrops the board keeps$/);
    expect(await readFile(board, 'utf8')).toBe(before);
    expect(existsSync(board.replace(/\.kicad_pcb$/, '-drc.json'))).toBe(false);
  });

  it('keeps a CRLF board CRLF', async () => {
    const crlf = unfilled.replace(/\n/g, '\r\n');
    const r = await refreshZoneFills(await project(crlf));
    expect(r.text.replace(/\r\n/g, '')).not.toContain('\n');
    expect(r.text.replace(/\r\n/g, '\n')).toBe(refreshed.text);
  });
});

describe('zone fill refresh without a usable kicad-cli', () => {
  const saved = process.env.COPPERHEAD_KICAD_CLI;
  const savedPython = process.env.COPPERHEAD_KICAD_PYTHON;
  afterEach(() => {
    if (saved === undefined) delete process.env.COPPERHEAD_KICAD_CLI;
    else process.env.COPPERHEAD_KICAD_CLI = saved;
    if (savedPython === undefined) delete process.env.COPPERHEAD_KICAD_PYTHON;
    else process.env.COPPERHEAD_KICAD_PYTHON = savedPython;
    resetKicadCliCache();
  });

  /** A fake kicad-cli that prints `help` and records each call in `log`. */
  async function fakeKicad(help: string): Promise<{ log: string }> {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-zones-fake-'));
    dirs.push(dir);
    const log = path.join(dir, 'calls.log');
    const bin = path.join(dir, 'kicad-cli');
    await writeFile(bin, `#!/bin/sh\necho "$@" >> "${log}"\necho "${help}"\n`, 'utf8');
    await chmod(bin, 0o755);
    process.env.COPPERHEAD_KICAD_CLI = bin;
    // and no KiCad Python to refill with instead, even where python3 has pcbnew
    process.env.COPPERHEAD_KICAD_PYTHON = path.join(dir, 'no-such-python');
    resetKicadCliCache();
    return { log };
  }

  it('reads the refill and resave flags from help text', () => {
    expect(hasZoneRefillFlags('[--exit-code-violations] [--refill-zones] [--save-board] INPUT_FILE')).toBe(true);
    expect(hasZoneRefillFlags('[--exit-code-violations] [--refill-zones] INPUT_FILE')).toBe(false);
    expect(hasZoneRefillFlags('Usage: pcb drc [--help] [--output OUTPUT_FILE] INPUT_FILE')).toBe(false);
    expect(hasBoardResaveFlag('Usage: pcb upgrade [--help] [--force] INPUT_FILE')).toBe(true);
    expect(hasBoardResaveFlag('Error: unknown command: upgrade')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('says refill is unavailable when kicad-cli has no refill flags, and refills nothing (AC-22.7)', async () => {
    const { log } = await fakeKicad('Usage: pcb drc [--help] [--output OUTPUT_FILE] [--exit-code-violations] INPUT_FILE');
    expect(await zoneRefillSupported()).toBe(false);
    await expect(refreshZoneFills(await project(await fixture('unfilled')))).rejects.toBeInstanceOf(ZoneRefillUnavailableError);
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['pcb drc --help']);
  });

  // 0.15.0 test report, bug 2: KiCad 9's kicad-cli has no --refill-zones or
  // --save-board, but its Python module has the same filler. A stand-in
  // kicad-cli hides the two flags from the real one's help, the way KiCad 9's
  // lacks them, and passes every other call through.
  it.skipIf(process.platform === 'win32')('refills through KiCad\'s Python when kicad-cli has no refill flags, with the fills kicad-cli computes', async () => {
    resetKicadCliCache();
    const real = kicadCliPath({ env: process.env, exists: existsSync });
    const python = real ? await refillPython() : null;
    if (!real || !python) return; // no KiCad Python here (CI without pcbnew): nothing to compare against
    const unfilled = await fixture('unfilled');
    const byCli = await refreshZoneFills(await project(unfilled));

    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-zones-k9-'));
    dirs.push(dir);
    const bin = path.join(dir, 'kicad-cli');
    await writeFile(
      bin,
      `#!/bin/sh\nif [ "$1 $2 $3" = "pcb drc --help" ]; then "${real}" "$@" | sed -e 's/ \\[--refill-zones\\]//' -e 's/ \\[--save-board\\]//' -e '/--refill-zones/d' -e '/--save-board/d'; exit 0; fi\nexec "${real}" "$@"\n`,
      'utf8',
    );
    await chmod(bin, 0o755);
    process.env.COPPERHEAD_KICAD_CLI = bin;
    // nothing sits beside the stand-in, so name KiCad's Python as a user would
    process.env.COPPERHEAD_KICAD_PYTHON = python;
    resetKicadCliCache();
    expect(await zoneRefillSupported()).toBe(false);
    const byPython = await refreshZoneFills(await project(unfilled)).finally(() => {
      delete process.env.COPPERHEAD_KICAD_PYTHON;
    });
    expect(byPython.zones).toEqual(byCli.zones);
    expect(byPython.text).toBe(byCli.text);
    expect(byPython.report?.ok).toBe(byCli.report?.ok);
  }, 180_000);

  it.skipIf(process.platform === 'win32')('names KiCad 10 and KiCad\'s Python when neither can refill', async () => {
    await fakeKicad('Usage: pcb drc [--help] [--output OUTPUT_FILE] INPUT_FILE');
    const err = await refreshZoneFills(await project(await fixture('unfilled'))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZoneRefillUnavailableError);
    expect((err as Error).message).toMatch(/KiCad 10 added them/);
    expect((err as Error).message).toMatch(/COPPERHEAD_KICAD_PYTHON/);
    expect((err as Error).message).not.toMatch(/KiCad 9 or later has them/);
  });

  it.skipIf(process.platform === 'win32')('runs no kicad-cli for a board without pours', async () => {
    const { log } = await fakeKicad('');
    const text = v8('  (gr_line (start 0 0) (end 1 1) (layer "Edge.Cuts") (uuid "11111111-0000-4000-8000-000000000000"))');
    const r = await refreshZoneFills(await project(text));
    expect(r).toEqual({ text, changed: false, zones: [], idsAssigned: false, report: null });
    expect(existsSync(log)).toBe(false);
  });
});
