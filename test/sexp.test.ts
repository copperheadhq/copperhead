import { describe, it, expect } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkLegibility } from '../src/kicad/legibility.js';
import { measureWiringStyle } from '../src/kicad/score.js';
import { listSymbols, listNets, pinNets, parseSexp, readSheetGeometry } from '../src/kicad/sexp.js';
import { FIXTURE, tempFixtureRepo } from './helpers.js';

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

  it('reads the embedded symbol variant selected by lib_name', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const source = await readFile(sch, 'utf8');
      // The variant is wider and its first pin reaches the new wire.
      const resistor = source.slice(
        source.indexOf('(symbol "Device:R"'),
        source.indexOf('(symbol "fixture:ESP32-S3-MINI"'),
      );
      const variant = resistor.replace('"Device:R"', '"Device:R_1"')
        .replaceAll('"R_0_', '"R_1_0_')
        .replaceAll('"R_1_1"', '"R_1_1_1"')
        .replace('(end 1.016 2.54)', '(end 5.08 2.54)')
        .replace('(at 0 3.81 270)', '(at 0 5.08 270)')
        .replace('(name "~"', '(name "VARIANT"');
      const withVariant = source.replace(resistor, `${resistor}${variant}`)
        .replace('(lib_id "Device:R")', '(lib_name "Device:R_1")\n    (lib_id "Device:R")');
      await writeFile(sch, `${withVariant.slice(0, withVariant.lastIndexOf(')'))}
        (text "X" (at 92.71 95.25 0) (effects (font (size 1.27 1.27))))
        (wire (pts (xy 88.9 90.17) (xy 127 90.17)))
        (wire (pts (xy 127 90.17) (xy 127 91.44)))
      )`);

      expect((await listSymbols(sch)).find((sym) => sym.ref === 'R1')?.libId).toBe('Device:R');
      const pins = await pinNets(sch);
      expect(pins.find((pin) => pin.ref === 'R1' && pin.pinNumber === '1')?.pinName).toBe('VARIANT');
      expect(pins.find((pin) => pin.ref === 'R2' && pin.pinNumber === '1')?.pinName).toBe('~');
      const geometry = await readSheetGeometry(sch);
      expect(geometry[0]?.symbols.find((sym) => sym.ref === 'R1')?.embeddedLibName).toBe('Device:R_1');
      expect(measureWiringStyle(geometry)).toMatchObject({ twoPinAttached: 1, twoPinIslands: 1, icPinsWired: 1 });
      expect((await checkLegibility(sch)).findings).toContainEqual(expect.objectContaining({
        kind: 'text-collision',
        refs: ['text "X"', 'R1'],
      }));
    } finally {
      await cleanup();
    }
  });

  it('classifies a reused variant name using its own sheet library', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const root = path.join(repo, 'root.kicad_sch');
    const child = path.join(repo, 'child.kicad_sch');
    const pin = '(pin passive line (at 0 0 0) (length 0) (name "~") (number "1"))';
    const libs = (power: string): string => `(lib_symbols
      (symbol "Test:Base" (symbol "Base_1_1" ${pin}))
      (symbol "Test:Variant" ${power} (symbol "Variant_1_1" ${pin})))`;
    const placed = (ref: string, value: string, variant = ''): string => `(symbol
      (lib_id "Test:Base") ${variant} (at 50.8 50.8 0) (unit 1)
      (property "Reference" "${ref}") (property "Value" "${value}"))`;
    const variant = '(lib_name "Test:Variant")';
    try {
      await writeFile(root, `(kicad_sch
        ${libs('(power)')}
        ${placed('R1', '10k')}
        ${placed('#PWR01', 'RAIL', variant)}
        (sheet (property "Sheetname" "Child") (property "Sheetfile" "child.kicad_sch"))
      )`);
      await writeFile(child, `(kicad_sch ${libs('')} ${placed('U2', 'Sensor', variant)})`);

      expect((await listSymbols(root)).map((sym) => sym.ref)).toEqual(['R1', 'U2']);
      expect(await listNets(root)).toEqual(['RAIL']);
      expect(await pinNets(root)).toEqual([
        { ref: 'R1', pinNumber: '1', pinName: '~', net: 'RAIL' },
        { ref: 'U2', pinNumber: '1', pinName: '~', net: null },
      ]);
      const [parent, nested] = await readSheetGeometry(root);
      expect(parent?.symbols.find((sym) => sym.ref === '#PWR01')?.isPower).toBe(true);
      expect(nested?.symbols.find((sym) => sym.ref === 'U2')?.isPower).toBe(false);
    } finally {
      await cleanup();
    }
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
