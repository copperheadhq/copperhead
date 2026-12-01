import { describe, it, expect } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { listSymbols, listNets, pinNets, parseSexp } from '../src/kicad/sexp.js';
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

  it.each(['hide', '(hide yes)'])('names hidden power-input nets with %s', async (hidden) => {
    const { repo, cleanup } = await tempFixtureRepo();
    const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
    try {
      const source = (await readFile(sch, 'utf8')).replace(/\r\n/g, '\n')
        .replace(/\(pin passive (line[^\n]*)\n(\s+)\(name "GPIO0"/, `(pin power_in $1 ${hidden}\n$2(name "GND"`)
        .replace(/\(pin passive (line[^\n]*)\n(\s+)\(name "GPIO3"/, `(pin passive $1 ${hidden}\n$2(name "3V3"`)
        .replace(/\(pin passive (line[^\n]*)\n(\s+)\(name "GPIO14"/, `(pin power_in $1 ${hidden}\n$2(name "VCC"`)
        .replace(/^  \(no_connect \(at 127 (?:96\.52|99\.06)\) [^\n]+\n/gm, '');
      await writeFile(sch, source);

      const pins = new Map((await pinNets(sch)).map((pin) => [`${pin.ref}.${pin.pinNumber}`, pin.net]));
      expect(pins.get('U1.3')).toBe('GND');
      expect(pins.get('U1.4')).toBeNull();
      expect(pins.get('U1.5')).toBe('KEY_DAH');
      expect(pins.get('R2.1')).toBe('KEY_DAH');

      const withoutLabels = source.replace(/^  \(global_label "KEY_DAH".*?^  \)\n/gms, '');
      expect(withoutLabels).not.toContain('"KEY_DAH"');
      await writeFile(sch, `${withoutLabels.slice(0, withoutLabels.lastIndexOf(')'))}
        (wire (pts (xy 127 101.6) (xy 96.52 101.6)))
        (wire (pts (xy 96.52 101.6) (xy 96.52 106.68)))
      )`);
      const wired = new Map((await pinNets(sch)).map((pin) => [`${pin.ref}.${pin.pinNumber}`, pin.net]));
      expect(wired.get('U1.5')).toBe('VCC');
      expect(wired.get('R2.1')).toBe('VCC');
    } finally {
      await cleanup();
    }
  });

  it.each(['label', 'hierarchical_label'])('joins %s anchors without overriding a hidden power name', async (kind) => {
    const { repo, cleanup } = await tempFixtureRepo();
    const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
    try {
      const source = (await readFile(sch, 'utf8')).replace(/\r\n/g, '\n')
        .replace(/\(pin passive (line[^\n]*)\n(\s+)\(name "GPIO14"/, '(pin power_in $1 hide\n$2(name "VCC"');
      const label = /^(  \()global_label(?= "KEY_DAH")/gm;
      expect(source.match(label)).toHaveLength(2);

      await writeFile(sch, source.replace(label, `$1${kind}`));
      const equivalentPins = async () => (await pinNets(sch))
        .filter((pin) => (pin.ref === 'U1' && pin.pinNumber === '5') || (pin.ref === 'R2' && pin.pinNumber === '1'))
        .map((pin) => pin.net);
      expect(await equivalentPins()).toEqual(['VCC', 'VCC']);

      // One global anchor names the net and still joins the other sheet-local anchor.
      await writeFile(sch, source.replace(new RegExp(label.source, 'm'), `$1${kind}`));
      expect(await equivalentPins()).toEqual(['KEY_DAH', 'KEY_DAH']);
    } finally {
      await cleanup();
    }
  });

  it('keeps competing hidden power names unresolved until a global label names the group', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const sch = path.join(repo, 'conflicting-power.kicad_sch');
    const content = `(kicad_sch
      (lib_symbols
        (symbol "Test:HiddenPower"
          (pin power_in line (at 0 0 0) (hide yes) (name "GND") (number "1"))
          (pin power_in line (at 0 -2.54 0) (hide yes) (name "VCC") (number "2"))
          (pin power_in line (at 0 -5.08 0) (hide yes) (name "GND") (number "3"))))
      (symbol (lib_id "Test:HiddenPower") (at 50.8 50.8 0) (property "Reference" "U1"))
      (wire (pts (xy 50.8 50.8) (xy 50.8 53.34)))
      (wire (pts (xy 50.8 53.34) (xy 50.8 55.88)))
    `;
    const nets = async () => (await pinNets(sch)).map((pin) => pin.net);
    try {
      await writeFile(sch, content + ')');
      expect(await nets()).toEqual([null, null, null]);

      await writeFile(sch, content + '(label "EXPLICIT" (at 50.8 53.34 0)))');
      expect(await nets()).toEqual([null, null, null]);

      await writeFile(sch, content + '(global_label "EXPLICIT" (at 50.8 53.34 0)))');
      expect(await nets()).toEqual(['EXPLICIT', 'EXPLICIT', 'EXPLICIT']);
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
