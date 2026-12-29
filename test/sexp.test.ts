import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { listSymbols, listNets, pinNets, pinAbsolute, parseSexp, children, child } from '../src/kicad/sexp.js';
import { transformSym } from '../src/kicad/draft/engine.js';
import { exportNetlist, kicadCliVersion } from '../src/kicad/cli.js';
import { FIXTURE, tempFixtureRepo } from './helpers.js';

const HAS_KICAD = await kicadCliVersion().then(
  () => true,
  () => false,
);

const SCH = path.join(FIXTURE, 'hardware', 'open-key.kicad_sch');

describe('sexp parser', () => {
  it('parses quoted strings with escapes', () => {
    const [node] = parseSexp('(a "b \\"c\\"" d)');
    expect(node).toEqual(['a', 'b "c"', 'd']);
  });

  it('lists real symbols with refdes, value, footprint (AC-1.2 source)', async () => {
    const syms = await listSymbols(SCH);
    expect(syms.map((s) => s.ref)).toEqual(['R1', 'R2', 'U1']);
    const r1 = syms.find((s) => s.ref === 'R1')!;
    expect(r1.value).toBe('10k');
    expect(r1.footprint).toBe('Resistor_SMD:R_0603_1608Metric');
    const u1 = syms.find((s) => s.ref === 'U1')!;
    expect(u1.value).toBe('ESP32-S3-MINI');
  });

  it('lists nets from labels', async () => {
    const nets = await listNets(SCH);
    expect(nets).toEqual(['3V3', 'EN', 'GND', 'KEY_DAH']);
  });

  it('maps pins to nets geometrically (AC-1.3 source)', async () => {
    const pins = await pinNets(SCH);
    const u1 = new Map(pins.filter((p) => p.ref === 'U1').map((p) => [p.pinName, p.net]));
    expect(u1.get('GPIO14')).toBe('KEY_DAH');
    expect(u1.get('3V3')).toBe('3V3');
    expect(u1.get('GND')).toBe('GND');
    expect(u1.get('EN')).toBe('EN');
    expect(u1.get('GPIO0')).toBeNull();
    const r2 = new Map(pins.filter((p) => p.ref === 'R2').map((p) => [p.pinNumber, p.net]));
    expect(r2.get('1')).toBe('KEY_DAH');
    expect(r2.get('2')).toBe('GND');
  });

  it('supports custom power symbol libraries dynamically', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const customSch = path.join(repo, 'custom.kicad_sch');
      const content = `(kicad_sch
        (version 20231120)
        (uuid "0a0a0a0a-0000-4000-8000-000000000001")
        (lib_symbols
          (symbol "CustomPower:GND" (power)
            (pin power_in line (at 0 0 0) (length 0) hide
              (name "GND" (effects (font (size 1.27 1.27))))
              (number "1" (effects (font (size 1.27 1.27))))
            )
          )
          (symbol "Device:R"
            (property "Reference" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
            (property "Value" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
            (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
            (pin passive line (at 0 3.81 270) (length 1.27)
              (name "~" (effects (font (size 1.27 1.27))))
              (number "1" (effects (font (size 1.27 1.27))))
            )
            (pin passive line (at 0 -3.81 90) (length 1.27)
              (name "~" (effects (font (size 1.27 1.27))))
              (number "2" (effects (font (size 1.27 1.27))))
            )
          )
        )
        (symbol
          (lib_id "CustomPower:GND")
          (at 10 6.19 0)
          (uuid "0d0d0d0d-0000-4000-8000-000000000001")
          (property "Reference" "#PWR1" (at 10 6.19 0) (effects (font (size 1.27 1.27)) hide))
          (property "Value" "GND" (at 10 6.19 0) (effects (font (size 1.27 1.27))))
          (property "Footprint" "" (at 10 6.19 0) (effects (font (size 1.27 1.27)) hide))
          (pin "1" (uuid "0e0e0e0e-0000-4000-8000-000000000001"))
        )
        (symbol
          (lib_id "Device:R")
          (at 10 10 0)
          (uuid "0d0d0d0d-0000-4000-8000-000000000002")
          (property "Reference" "R1" (at 10 10 0) (effects (font (size 1.27 1.27))))
          (property "Value" "10k" (at 10 10 0) (effects (font (size 1.27 1.27))))
          (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 10 10 0) (effects (font (size 1.27 1.27)) hide))
          (pin "1" (uuid "0e0e0e0e-0000-4000-8000-000000000002"))
          (pin "2" (uuid "0e0e0e0e-0000-4000-8000-000000000003"))
        )
        (wire
          (pts
            (xy 10 6.19)
            (xy 10 10)
          )
        )
      )`;

      const { writeFile } = await import('node:fs/promises');
      await writeFile(customSch, content, 'utf8');

      // 1. listSymbols: should EXCLUDE CustomPower:GND (only return R1)
      const syms = await listSymbols(customSch);
      expect(syms.map((s) => s.ref)).toEqual(['R1']);

      // 2. listNets: should INCLUDE "GND"
      const nets = await listNets(customSch);
      expect(nets).toContain('GND');

      // 3. pinNets: R1 pin 1 connected to GND should have net "GND"
      const pins = await pinNets(customSch);
      const r1Pins = pins.filter((p) => p.ref === 'R1');
      expect(r1Pins.find((p) => p.pinNumber === '1')?.net).toBe('GND');
    } finally {
      await cleanup();
    }
  });

  it('treats legacy power: prefix symbols as power symbols (not real components)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const legacySch = path.join(repo, 'legacy.kicad_sch');
      const content = `(kicad_sch
        (version 20231120)
        (uuid "1a1a1a1a-0000-4000-8000-000000000001")
        (lib_symbols
          (symbol "power:GND"
            (pin power_in line (at 0 0 0) (length 0) hide
              (name "GND" (effects (font (size 1.27 1.27))))
              (number "1" (effects (font (size 1.27 1.27))))
            )
          )
          (symbol "Device:C"
            (property "Reference" "C" (at 0 0 0) (effects (font (size 1.27 1.27))))
            (property "Value" "100n" (at 0 0 0) (effects (font (size 1.27 1.27))))
            (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
            (pin passive line (at 0 3.81 270) (length 1.27)
              (name "~" (effects (font (size 1.27 1.27))))
              (number "1" (effects (font (size 1.27 1.27))))
            )
          )
        )
        (symbol
          (lib_id "power:GND")
          (at 10 5 0)
          (uuid "1d1d1d1d-0000-4000-8000-000000000001")
          (property "Reference" "#PWR1" (at 10 5 0) (effects (font (size 1.27 1.27)) hide))
          (property "Value" "GND" (at 10 5 0) (effects (font (size 1.27 1.27))))
          (pin "1" (uuid "1e1e1e1e-0000-4000-8000-000000000001"))
        )
        (symbol
          (lib_id "Device:C")
          (at 10 10 0)
          (uuid "1d1d1d1d-0000-4000-8000-000000000002")
          (property "Reference" "C1" (at 10 10 0) (effects (font (size 1.27 1.27))))
          (property "Value" "100n" (at 10 10 0) (effects (font (size 1.27 1.27))))
          (property "Footprint" "Capacitor_SMD:C_0402_1005Metric" (at 10 10 0) (effects (font (size 1.27 1.27)) hide))
          (pin "1" (uuid "1e1e1e1e-0000-4000-8000-000000000002"))
        )
      )`;

      const { writeFile } = await import('node:fs/promises');
      await writeFile(legacySch, content, 'utf8');

      // power:GND must be excluded; only Device:C (C1) is a real component
      const syms = await listSymbols(legacySch);
      expect(syms.map((s) => s.ref)).toEqual(['C1']);
    } finally {
      await cleanup();
    }
  });
});

describe('quoted-string escapes', () => {
  it('maps \\n and \\t to real newline and tab, not the literal letters', () => {
    // KiCad writes multi-line text items as `line1\nline2`; reading that as
    // `line1nline2` gives the legibility width model wrong content and length.
    const [node] = parseSexp('(text "line1\\nline2\\tend")');
    expect((node as unknown[])[1]).toBe('line1\nline2\tend');
  });

  it('keeps escaped quotes and backslashes as the literal character', () => {
    const [node] = parseSexp('(a "q\\"b" "s\\\\t")');
    expect((node as unknown[])[1]).toBe('q"b');
    expect((node as unknown[])[2]).toBe('s\\t');
  });
});

describe('pinAbsolute and pinNets across rotation x mirror combinations', () => {
  // Asymmetric coordinates (|px| != |py|, both nonzero) expose axis-swap and
  // rotation-before-mirror ordering bugs across all 12 KiCad orientations.
  const PIN1 = { x: 2.54, y: 5.08 };
  const PIN2 = { x: -1.27, y: -3.81 };

  const EXPECTED_PIN1_OFFSET: Array<{ rot: number; mirror: 'x' | 'y' | null; dx: number; dy: number }> = [
    { rot: 0, mirror: null, dx: 2.54, dy: -5.08 },
    { rot: 90, mirror: null, dx: -5.08, dy: -2.54 },
    { rot: 180, mirror: null, dx: -2.54, dy: 5.08 },
    { rot: 270, mirror: null, dx: 5.08, dy: 2.54 },
    { rot: 0, mirror: 'x', dx: 2.54, dy: 5.08 },
    { rot: 90, mirror: 'x', dx: -5.08, dy: 2.54 },
    { rot: 180, mirror: 'x', dx: -2.54, dy: -5.08 },
    { rot: 270, mirror: 'x', dx: 5.08, dy: -2.54 },
    { rot: 0, mirror: 'y', dx: -2.54, dy: -5.08 },
    { rot: 90, mirror: 'y', dx: 5.08, dy: -2.54 },
    { rot: 180, mirror: 'y', dx: 2.54, dy: 5.08 },
    { rot: 270, mirror: 'y', dx: -5.08, dy: 2.54 },
  ];

  function expectedOffset(rot: number, mirror: 'x' | 'y' | null, p: { x: number; y: number }): { dx: number; dy: number } {
    const r = ((rot % 360) + 360) % 360;
    let dx = r === 90 ? -p.y : r === 180 ? -p.x : r === 270 ? p.y : p.x;
    let dy = -(r === 90 ? p.x : r === 180 ? -p.y : r === 270 ? -p.x : p.y);
    if (mirror === 'y') dx = -dx;
    if (mirror === 'x') dy = -dy;
    return { dx: Math.round(dx * 10000) / 10000, dy: Math.round(dy * 10000) / 10000 };
  }

  function build12ComboSchematic(): string {
    const libSym = `(symbol "Test:Asym"
      (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27))))
      (property "Value" "Asym" (at 0 0 0) (effects (font (size 1.27 1.27))))
      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
      (symbol "Asym_1_1"
        (pin passive line (at ${PIN1.x} ${PIN1.y} 0) (length 0) (name "A" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at ${PIN2.x} ${PIN2.y} 180) (length 0) (name "B" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      )
    )`;
    const lines = [
      `(kicad_sch (version 20231120) (uuid "00000000-0000-4000-8000-000000000001")`,
      `  (lib_symbols ${libSym})`,
    ];
    EXPECTED_PIN1_OFFSET.forEach(({ rot, mirror }, i) => {
      const idx = i + 1;
      const ref = `U${idx}`;
      const ox = 100 * idx;
      const oy = 100;
      const mirrorClause = mirror ? `(mirror ${mirror})` : '';
      lines.push(
        `  (symbol (lib_id "Test:Asym") (at ${ox} ${oy} ${rot}) ${mirrorClause} (uuid "00000000-0000-4000-8000-${String(idx).padStart(12, '0')}")`,
        `    (property "Reference" "${ref}" (at ${ox} ${oy} 0) (effects (font (size 1.27 1.27))))`,
        `    (property "Value" "Asym" (at ${ox} ${oy} 0) (effects (font (size 1.27 1.27))))`,
        `    (pin "1" (uuid "00000000-0000-4000-8001-${String(idx).padStart(12, '0')}"))`,
        `    (pin "2" (uuid "00000000-0000-4000-8002-${String(idx).padStart(12, '0')}"))`,
        `  )`,
      );
      const o1 = expectedOffset(rot, mirror, PIN1);
      const o2 = expectedOffset(rot, mirror, PIN2);
      lines.push(
        `  (global_label "${ref}_P1" (shape passive) (at ${ox + o1.dx} ${oy + o1.dy} 0) (effects (font (size 1.27 1.27))) (uuid "00000000-0000-4000-8003-${String(idx).padStart(12, '0')}"))`,
        `  (global_label "${ref}_P2" (shape passive) (at ${ox + o2.dx} ${oy + o2.dy} 0) (effects (font (size 1.27 1.27))) (uuid "00000000-0000-4000-8004-${String(idx).padStart(12, '0')}"))`,
      );
    });
    lines.push(')');
    return lines.join('\n');
  }

  it('computes exact schematic coordinates for all 12 rotation x mirror combinations', () => {
    for (const { rot, mirror, dx, dy } of EXPECTED_PIN1_OFFSET) {
      expect(pinAbsolute({ x: 100, y: 200, rot }, mirror, PIN1), `rot=${rot} mirror=${mirror}`).toEqual({
        x: 100 + dx,
        y: 200 + dy,
      });
    }
  });

  it('draft engine transformSym matches pinAbsolute across all 12 rotation x mirror combinations', () => {
    const sym = {
      libId: 'Test:Asym',
      sourceText: '',
      pins: [
        { number: '1', name: 'A', etype: 'passive' as const, x: PIN1.x, y: PIN1.y, length: 0, angle: 0 },
        { number: '2', name: 'B', etype: 'passive' as const, x: PIN2.x, y: PIN2.y, length: 0, angle: 180 },
      ],
      body: { minX: -2.54, minY: -5.08, maxX: 2.54, maxY: 5.08 },
    };
    const symAt = { x: 100, y: 200 };
    for (const { rot, mirror } of EXPECTED_PIN1_OFFSET) {
      const transformed = transformSym(sym, rot, mirror ?? undefined);
      for (const orig of sym.pins) {
        const tp = transformed.pins.find((p) => p.number === orig.number)!;
        const enginePinAt = {
          x: Math.round((symAt.x + tp.x) * 10000) / 10000,
          y: Math.round((symAt.y - tp.y) * 10000) / 10000,
        };
        expect(enginePinAt, `rot=${rot} mirror=${mirror} pin=${orig.number}`).toEqual(
          pinAbsolute({ ...symAt, rot }, mirror, orig),
        );
      }
    }
  });

  it('maps asymmetric pins to nets across all 12 rotation x mirror combinations', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const { writeFile } = await import('node:fs/promises');
      const sch = path.join(repo, 'matrix.kicad_sch');
      await writeFile(sch, build12ComboSchematic(), 'utf8');
      const pins = await pinNets(sch);
      for (let i = 1; i <= EXPECTED_PIN1_OFFSET.length; i++) {
        const ref = `U${i}`;
        expect(pins.find((p) => p.ref === ref && p.pinNumber === '1')?.net, `${ref}.1`).toBe(`${ref}_P1`);
        expect(pins.find((p) => p.ref === ref && p.pinNumber === '2')?.net, `${ref}.2`).toBe(`${ref}_P2`);
      }
    } finally {
      await cleanup();
    }
  });

  it.skipIf(!HAS_KICAD)('agrees with kicad-cli netlist export across all 12 orientations and rotated+mirrored 2-pin diode', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const { writeFile } = await import('node:fs/promises');
      const sch = path.join(repo, 'matrix.kicad_sch');
      await writeFile(sch, build12ComboSchematic(), 'utf8');

      const [netText, pins] = await Promise.all([exportNetlist(sch), pinNets(sch)]);
      const root = parseSexp(netText)[0]!;
      const netsNode = child(root, 'nets')!;
      const kicadPins = new Map<string, string>();
      for (const n of children(netsNode, 'net')) {
        const name = (child(n, 'name')?.[1] as string) ?? '';
        for (const nd of children(n, 'node')) {
          const ref = child(nd, 'ref')?.[1] as string;
          const pin = child(nd, 'pin')?.[1] as string;
          kicadPins.set(`${ref}.${pin}`, name);
        }
      }
      expect(kicadPins.size).toBe(24);
      for (const [k, kNet] of kicadPins) {
        const [ref, pin] = k.split('.') as [string, string];
        expect(pins.find((p) => p.ref === ref && p.pinNumber === pin)?.net, k).toBe(kNet);
      }

      // StickHub D25/D23 pattern: 2-pin horizontal symbol placed at (at X Y 270) (mirror x)
      const diodeSch = path.join(repo, 'diode.kicad_sch');
      await writeFile(
        diodeSch,
        `(kicad_sch (version 20231120) (uuid "00000000-0000-4000-8000-000000000090")
          (lib_symbols
            (symbol "Device:D_TVS"
              (property "Reference" "D" (at 0 0 0) (effects (font (size 1.27 1.27))))
              (property "Value" "D_TVS" (at 0 0 0) (effects (font (size 1.27 1.27))))
              (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
              (symbol "D_TVS_1_1"
                (pin passive line (at -3.81 0 0) (length 2.54) (name "A1" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
                (pin passive line (at 3.81 0 180) (length 2.54) (name "A2" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
              )
            )
          )
          (symbol (lib_id "Device:D_TVS") (at 100 100 270) (mirror x) (uuid "00000000-0000-4000-8000-000000000091")
            (property "Reference" "D25" (at 100 100 0) (effects (font (size 1.27 1.27))))
            (property "Value" "D_TVS" (at 100 100 0) (effects (font (size 1.27 1.27))))
            (pin "1" (uuid "00000000-0000-4000-8000-000000000092"))
            (pin "2" (uuid "00000000-0000-4000-8000-000000000093"))
          )
          (global_label "GND" (shape passive) (at 100 103.81 0) (effects (font (size 1.27 1.27))) (uuid "00000000-0000-4000-8000-000000000094"))
          (global_label "+5V" (shape passive) (at 100 96.19 0) (effects (font (size 1.27 1.27))) (uuid "00000000-0000-4000-8000-000000000095"))
        )`,
        'utf8',
      );
      const [dNetText, dPins] = await Promise.all([exportNetlist(diodeSch), pinNets(diodeSch)]);
      const dRoot = parseSexp(dNetText)[0]!;
      const dKicadPins = new Map<string, string>();
      for (const n of children(child(dRoot, 'nets')!, 'net')) {
        const name = (child(n, 'name')?.[1] as string) ?? '';
        for (const nd of children(n, 'node')) {
          const ref = child(nd, 'ref')?.[1] as string;
          const pin = child(nd, 'pin')?.[1] as string;
          dKicadPins.set(`${ref}.${pin}`, name);
        }
      }
      expect([...dKicadPins.keys()].sort()).toEqual(['D25.1', 'D25.2']);
      for (const [k, kNet] of dKicadPins) {
        const [ref, pin] = k.split('.') as [string, string];
        expect(dPins.find((p) => p.ref === ref && p.pinNumber === pin)?.net, k).toBe(kNet);
      }
    } finally {
      await cleanup();
    }
  });
});
