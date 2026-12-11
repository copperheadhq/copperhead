import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parseManifest, MANIFEST_VERSION } from '../src/kicad/parts/manifest.js';
import { passiveDefault, allPassiveFootprints, isPassivePrefix } from '../src/kicad/parts/passives.js';
import {
  validatePartsManifest,
  formatManifestFindings,
  subsystemHeadings,
  substitutionCarriesChosen,
  getSiPrefixM,
} from '../src/kicad/parts/validate.js';
import { SymbolSource } from '../src/kicad/draft/symsource.js';
import { FootprintResolver, footprintSearchDirs } from '../src/kicad/footprints.js';
import { symbolSearchDirs, resolveLibrarySymbol } from '../src/kicad/symlib.js';

// structured-part-selection: the parts manifest is the stage-3 artifact, and
// the validator is the one function behind draft_bom, the completion
// predicate and the finish gate (design D2). Fixture symbol library, fixture
// stock footprints in a temp dir, no kicad-cli.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SYMLIB = path.join(HERE, 'fixtures', 'symlib');

const SUBSYSTEMS = '# Subsystems\n\n## Power\n\nrail\n\n## MCU\n\ncore\n\n## Overview\n\nprose only\n';

function mod(name: string, pads: string[]): string {
  return `(footprint "${name}" (version 20240108) (generator "test") (layer "F.Cu")\n${pads
    .map((p) => `  (pad "${p}" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))`)
    .join('\n')}\n)\n`;
}

let stock: string;
let repo: string;
let footprints: FootprintResolver;
let symbols: SymbolSource;

beforeAll(async () => {
  stock = await mkdtemp(path.join(tmpdir(), 'copperhead-stockfp-'));
  const libs: Record<string, Record<string, string[]>> = {
    Resistor_SMD: { R_0603_1608Metric: ['1', '2'], R_0402_1005Metric: ['1', '2'] },
    Capacitor_SMD: { C_0402_1005Metric: ['1', '2'], C_0603_1608Metric: ['1', '2'] },
    Package_SO: {
      'SOIC-8_3.9x4.9mm_P1.27mm': ['1', '2', '3', '4', '5', '6', '7', '8'],
      'SOIC-14_3.9x8.7mm_P1.27mm': [...Array(14)].map((_, i) => String(i + 1)),
      'SOIC-6_3.9x4.9mm_P1.27mm': ['1', '2', '3', '4', '5', '6'],
    },
    'Connector_PinHeader_2.54mm': { 'PinHeader_1x03_P2.54mm_Vertical': ['1', '2', '3'] },
  };
  for (const [lib, mods] of Object.entries(libs)) {
    const dir = path.join(stock, `${lib}.pretty`);
    await mkdir(dir, { recursive: true });
    for (const [name, pads] of Object.entries(mods)) await writeFile(path.join(dir, `${name}.kicad_mod`), mod(name, pads));
  }
  repo = await mkdtemp(path.join(tmpdir(), 'copperhead-manifest-'));
  footprints = await FootprintResolver.create({ projectDir: repo, stockDirs: [stock], global: false, kicadMajor: null, env: {} });
  symbols = new SymbolSource(repo, [SYMLIB]);
});

afterAll(async () => {
  await rm(stock, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

const U1 = { ref: 'U1', value: 'MCU8', libId: 'CopperMCU:MCU8', footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm', mpn: 'MCU8-SOIC', group: 'MCU', rationale: 'controller' };
const J1 = { ref: 'J1', value: 'Conn_01x03', libId: 'CopperConn:Conn_01x03', footprint: 'Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical', mpn: 'PH-3', group: 'Power' };
const R1 = { ref: 'R1', value: '10k', package: '0603', group: 'MCU' };
const C1 = { ref: 'C1', value: '100n', package: '0402', group: 'MCU' };

function manifest(parts: object[], extra: object = {}): string {
  return JSON.stringify({ version: MANIFEST_VERSION, parts, ...extra });
}

async function validate(json: string, subsystems: string | null = SUBSYSTEMS) {
  const { manifest: m, findings } = parseManifest(json);
  if (!m) throw new Error(`shape findings: ${findings.map((f) => f.detail).join('; ')}`);
  return validatePartsManifest(m, { symbols, footprints, subsystemsMd: subsystems });
}

describe('parseManifest (shape)', () => {
  it('refuses invalid JSON, a wrong version, and a non-array parts', () => {
    expect(parseManifest('{').manifest).toBeNull();
    expect(parseManifest('{').findings[0]!.detail).toMatch(/not valid JSON/);
    expect(parseManifest('{"version":2,"parts":[]}').findings[0]!.detail).toMatch(/unsupported manifest version 2/);
    expect(parseManifest('{"version":1,"parts":{}}').findings[0]!.detail).toMatch(/"parts" must be an array/);
  });

  it('refuses grouped and duplicate refdes, naming the entry', () => {
    const r = parseManifest(manifest([{ ref: 'C5-C8', value: '100n' }, { ref: 'R1', value: '1k' }, { ref: 'R1', value: '2k' }, { ref: 'R1, R2', value: '1k' }]));
    expect(r.manifest).toBeNull();
    const details = r.findings.map((f) => f.detail);
    expect(details.some((d) => d.startsWith('C5-C8: one entry per refdes'))).toBe(true);
    expect(details).toContain('duplicate refdes R1');
    expect(details.some((d) => d.startsWith('R1, R2: one entry per refdes'))).toBe(true);
  });

  it('refuses wrong field types with the field named', () => {
    const r = parseManifest(manifest([{ ref: 'U1', value: 'X', group: 5 }, { ref: 'U2', value: 'Y', offBoard: 'yes' }]));
    expect(r.findings.map((f) => f.detail)).toEqual([
      'U1: "group" must be a string, got 5',
      'U2: "offBoard" must be true or false, got "yes"',
    ]);
  });

  it('requires a reason on every substitution', () => {
    const r = parseManifest(manifest([U1], { substitutions: [{ ref: 'U1', wanted: 'DRV8701', chosen: 'MCU8' }] }));
    expect(r.manifest).toBeNull();
    expect(r.findings[0]!.detail).toMatch(/substitution needs a non-empty "reason"/);
  });

  it('trims and keeps optional fields, dropping empty ones', () => {
    const r = parseManifest(manifest([{ ref: ' R1 ', value: ' 10k ', package: '0603', mpn: '', verified: true }]));
    expect(r.manifest?.parts[0]).toEqual({ ref: 'R1', value: '10k', package: '0603', verified: true });
  });
});

describe('passive table', () => {
  it('expands the common chips and through-hole packages', () => {
    expect(passiveDefault('R', '0603')).toEqual({ libId: 'Device:R', footprint: 'Resistor_SMD:R_0603_1608Metric' });
    expect(passiveDefault('C', '0402')).toEqual({ libId: 'Device:C', footprint: 'Capacitor_SMD:C_0402_1005Metric' });
    expect(passiveDefault('D', 'SOD123')).toEqual({ libId: 'Device:D', footprint: 'Diode_SMD:D_SOD-123' });
    expect(passiveDefault('LED', '3mm')).toEqual({ libId: 'Device:LED', footprint: 'LED_THT:LED_D3.0mm' });
    expect(passiveDefault('led', '0805 metric')?.footprint).toBe('LED_SMD:LED_0805_2012Metric');
    expect(passiveDefault('R', '0603 Metric')?.footprint).toBe('Resistor_SMD:R_0603_1608Metric');
  });

  it('returns null for an unknown prefix or package', () => {
    expect(passiveDefault('U', '0603')).toBeNull();
    expect(passiveDefault('R', 'QFN')).toBeNull();
    expect(isPassivePrefix('U')).toBe(false);
    expect(isPassivePrefix('fb')).toBe(true);
  });

  it('emits only footprint ids and symbols installed in the stock libraries (skipped without KiCad)', async () => {
    const fpDirs = await footprintSearchDirs();
    const symDirs = await symbolSearchDirs();
    if (!fpDirs.length || !symDirs.length) return;
    const resolver = await FootprintResolver.create({ projectDir: tmpdir(), stockDirs: fpDirs, global: false, kicadMajor: null, env: {} });
    for (const id of allPassiveFootprints()) {
      const r = await resolver.resolve(id);
      expect(r.ok, id).toBe(true);
    }
    for (const libId of ['Device:R', 'Device:C', 'Device:C_Polarized', 'Device:L', 'Device:FerriteBead', 'Device:D', 'Device:LED', 'Device:Fuse', 'Device:Crystal', 'Device:Crystal_GND24', 'Switch:SW_Push', 'Connector:TestPoint']) {
      expect((await resolveLibrarySymbol(libId, symDirs)).status, libId).toBe('ok');
    }
  });
});

describe('validatePartsManifest', () => {
  it('accepts a clean manifest and fills passive ids from the package', async () => {
    const v = await validate(manifest([U1, J1, R1, C1]));
    expect(v.findings).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.stops).toEqual([]);
    const r1 = v.parts.find((p) => p.ref === 'R1')!;
    expect(r1.libId).toBe('Device:R');
    expect(r1.footprint).toBe('Resistor_SMD:R_0603_1608Metric');
    expect(r1.symbol?.pins.map((p) => p.number).sort()).toEqual(['1', '2']);
    expect(v.parts.find((p) => p.ref === 'U1')!.symbol?.pins).toHaveLength(8);
    // Overview has no parts: reported as a note, never a finding
    expect(v.emptyGroups).toEqual(['Overview']);
    expect(v.warnings.some((w) => w.includes('Overview'))).toBe(true);
  });

  it('refuses a description in value and names rationale as the home for prose', async () => {
    const v = await validate(manifest([{ ...R1, value: '1S Li-Po cell, 500 mAh, bare leads' }, U1, J1]));
    expect(v.findings.map((f) => f.detail)).toEqual(['R1: "value" reads as a description ("1S Li-Po cell, 500 mAh, bare leads"); keep the component value there and move the prose to "rationale"']);
  });

  it('checks groups both ways against SUBSYSTEMS.md', async () => {
    const v = await validate(manifest([{ ...U1, group: 'Radio' }, { ...R1, group: undefined }, J1]));
    const d = v.findings.map((f) => f.detail);
    expect(d).toContain('U1: group "Radio" is not a SUBSYSTEMS.md heading; available: Power, MCU, Overview');
    expect(d.some((x) => x.startsWith('R1: no "group"'))).toBe(true);
    expect(v.emptyGroups).toEqual(['MCU', 'Overview']);
  });

  it('skips group checks when SUBSYSTEMS.md is absent but still requires a group', async () => {
    const v = await validate(manifest([{ ...U1, group: 'Anything' }, { ...R1, group: undefined }]), null);
    expect(v.findings.map((f) => f.detail)).toEqual(['R1: no "group"; name the SUBSYSTEMS.md heading this part belongs to']);
    expect(v.emptyGroups).toBeNull();
  });

  it('requires libId, footprint and mpn on an active part, with the off-board escape named', async () => {
    const v = await validate(manifest([{ ref: 'U2', value: 'Thing', group: 'MCU' }]));
    const d = v.findings.map((f) => f.detail);
    expect(d.some((x) => x.startsWith('U2: no "libId"'))).toBe(true);
    expect(d.some((x) => x.includes('"offBoard": true'))).toBe(true);
    expect(d.some((x) => x.startsWith('U2: no "mpn"'))).toBe(true);
  });

  it('asks a passive for a package or explicit ids, and names unknown packages', async () => {
    const v = await validate(manifest([{ ref: 'R9', value: '1k', group: 'MCU' }, { ref: 'C9', value: '1u', package: 'QFN', group: 'MCU' }]));
    const d = v.findings.map((f) => f.detail);
    expect(d.some((x) => x.startsWith('R9: give "package"'))).toBe(true);
    expect(d.some((x) => x.startsWith('C9: package "QFN" is not known for a C part'))).toBe(true);
    // explicit ids on a passive win over the table
    const v2 = await validate(manifest([{ ref: 'R9', value: '1k', libId: 'Device:R', footprint: 'Resistor_SMD:R_0402_1005Metric', package: '0603', group: 'MCU' }]));
    expect(v2.parts[0]!.footprint).toBe('Resistor_SMD:R_0402_1005Metric');
  });

  it('reports an unresolvable lib_id with the real location', async () => {
    const v = await validate(manifest([{ ...U1, libId: 'Device:MCU8' }]));
    expect(v.findings[0]!.detail).toMatch(/U1: .*CopperMCU:MCU8/);
  });

  it('reports a footprint slip with the closest installed ids, not as a stop', async () => {
    const v = await validate(manifest([{ ...U1, footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.37mm' }]));
    expect(v.stops).toEqual([]);
    expect(v.findings[0]!.detail).toMatch(/U1: footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.37mm" is not in library "Package_SO"; installed: Package_SO:SOIC-8_3.9x4.9mm_P1.27mm/);
  });

  it('treats an uninstalled library as the user stop, not a finding', async () => {
    const v = await validate(manifest([{ ...U1, footprint: 'Vendor_QFN:QFN-8_Special' }]));
    expect(v.findings).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.stops.map((s) => `${s.ref} ${s.footprint} ${s.why}`)).toEqual(['U1 Vendor_QFN:QFN-8_Special no-library']);
    expect(formatManifestFindings(v)).toMatch(/need a library the user must install/);
  });

  it('refuses a pin with no pad, and an unpinned pad when a fitting variant exists', async () => {
    const six = await validate(manifest([{ ...U1, footprint: 'Package_SO:SOIC-6_3.9x4.9mm_P1.27mm' }]));
    expect(six.findings[0]!.detail).toMatch(/U1: pin\(s\) 7, 8 have no pad in footprint Package_SO:SOIC-6.*parts\.intent\.json/);
    const fourteen = await validate(manifest([{ ...U1, footprint: 'Package_SO:SOIC-14_3.9x8.7mm_P1.27mm' }]));
    expect(fourteen.findings[0]!.detail).toMatch(/pad\(s\) 9, 10, 11, 12, 13, 14 .* would float .*SOIC-8_3.9x4.9mm_P1.27mm in the same library matches/);
  });

  it('exempts an off-board entry from symbol, footprint and pad checks', async () => {
    const v = await validate(manifest([{ ref: 'BT1', value: '500mAh Li-Po', mpn: 'LP503035', offBoard: true, group: 'Power', rationale: 'bare leads to J1' }, U1, J1, R1]));
    expect(v.findings).toEqual([]);
    const bt = v.parts.find((p) => p.ref === 'BT1')!;
    expect(bt.offBoard).toBe(true);
    expect(bt.libId).toBeNull();
    expect(bt.footprint).toBeNull();
  });

  it('checks substitutions point at an entry that carries the chosen part', async () => {
    const v = await validate(
      manifest([U1, J1], {
        substitutions: [
          { ref: 'U1', wanted: 'DRV8701', chosen: 'MCU8', reason: 'no installed symbol for DRV8701' },
          { ref: 'U7', wanted: 'X', chosen: 'Y', reason: 'z' },
          { ref: 'J1', wanted: 'USB-C', chosen: 'Molex 1234', reason: 'none installed' },
        ],
      }),
    );
    expect(v.findings.map((f) => f.detail)).toEqual([
      'substitution for U7: no part entry has that refdes',
      'substitution for J1: "chosen" is "Molex 1234" but the entry carries value "Conn_01x03", mpn "PH-3"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
    ]);
  });

  describe('substitution procurement integrity regressions (Candidate C)', () => {
    it('rejects duplicate substitutions for the same refdes', async () => {
      const v = await validate(
        manifest([U1], {
          substitutions: [
            { ref: 'U1', wanted: 'DRV8701', chosen: 'MCU8', reason: 'first choice' },
            { ref: 'U1', wanted: 'DRV8702', chosen: 'MCU8', reason: 'duplicate choice' },
          ],
        }),
      );
      expect(v.findings.map((f) => f.detail)).toContain(
        'duplicate substitution for refdes "U1"; each refdes may have at most one substitution record',
      );
    });

    it('rejects spurious substring matches like chosen "0" against value "100k"', async () => {
      const R100k = { ref: 'R1', value: '100k', group: 'Power', package: '0603', mpn: 'RC0603FR-07100KL' };
      const v = await validate(
        manifest([R100k], {
          substitutions: [{ ref: 'R1', wanted: '10k', chosen: '0', reason: 'jumper' }],
        }),
      );
      expect(v.findings.map((f) => f.detail)).toContain(
        'substitution for R1: "chosen" is "0" but the entry carries value "100k", mpn "RC0603FR-07100KL"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });

    it('rejects voltage mismatches (e.g. 1.2V vs 3.3V LDO regulators)', async () => {
      const LDO = {
        ref: 'U2',
        value: 'TLV70233DBVR',
        group: 'Power',
        libId: 'Regulator_Linear:TLV70233DBVR',
        footprint: 'Package_TO_SOT_SMD:SOT-23-5',
        mpn: 'TLV70233DBVR',
      };
      const v = await validate(
        manifest([LDO], {
          substitutions: [{ ref: 'U2', wanted: 'MIC5365-3.3', chosen: 'TLV70012', reason: 'voltage mismatch' }],
        }),
      );
      expect(v.findings.map((f) => f.detail)).toContain(
        'substitution for U2: "chosen" is "TLV70012" but the entry carries value "TLV70233DBVR", mpn "TLV70233DBVR"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });

    it('rejects generic prefix matches where suffix is an electrical variant (e.g. AP2112K vs AP2112K-1.2TRG1)', async () => {
      const LDO12 = {
        ref: 'U5',
        value: '3.3V',
        group: 'Power',
        libId: 'Regulator_Linear:AP2112K-3.3',
        footprint: 'Package_TO_SOT_SMD:SOT-23-5',
        mpn: 'AP2112K-1.2TRG1',
      };
      const v = await validate(
        manifest([LDO12], {
          substitutions: [{ ref: 'U5', wanted: 'MIC5365-3.3', chosen: 'AP2112K', reason: 'generic prefix mismatch' }],
        }),
      );
      expect(v.findings.map((f) => f.detail)).toContain(
        'substitution for U5: "chosen" is "AP2112K" but the entry carries value "3.3V", mpn "AP2112K-1.2TRG1"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });

    it('rejects nearly identical manufacturer part numbers (e.g. 10k vs 100k MPNs, prefix truncations)', async () => {
      const R10k = { ref: 'R1', value: '10k', group: 'Power', package: '0603', mpn: 'RC0603FR-0710KL' };
      const v1 = await validate(
        manifest([R10k], {
          substitutions: [{ ref: 'R1', wanted: 'CRCW060310K0FKEA', chosen: 'RC0603FR-07100KL', reason: 'wrong value MPN' }],
        }),
      );
      expect(v1.findings.map((f) => f.detail)).toContain(
        'substitution for R1: "chosen" is "RC0603FR-07100KL" but the entry carries value "10k", mpn "RC0603FR-0710KL"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );

      const v2 = await validate(
        manifest([R10k], {
          substitutions: [{ ref: 'R1', wanted: 'CRCW060310K0FKEA', chosen: 'RC0603FR-0710', reason: 'truncated prefix' }],
        }),
      );
      expect(v2.findings.map((f) => f.detail)).toContain(
        'substitution for R1: "chosen" is "RC0603FR-0710" but the entry carries value "10k", mpn "RC0603FR-0710KL"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });

    it('rejects case/spacing differences that change real procurement identity (e.g. 100m vs 100M)', async () => {
      const R100M = { ref: 'R1', value: '100M', group: 'Power', package: '0603' };
      const v1 = await validate(
        manifest([R100M], {
          substitutions: [{ ref: 'R1', wanted: '100M', chosen: '100m', reason: 'milli vs mega mismatch' }],
        }),
      );
      expect(v1.findings.map((f) => f.detail)).toContain(
        'substitution for R1: "chosen" is "100m" but the entry carries value "100M"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );

      // Manifest validation for whitespace and SI unit variants
      const RmOhm = { ref: 'R2', value: '100 mΩ', group: 'Power', package: '0603' };
      const v2 = await validate(
        manifest([RmOhm], {
          substitutions: [{ ref: 'R2', wanted: '100 mΩ', chosen: '100 MΩ', reason: 'milli vs mega with space and omega' }],
        }),
      );
      expect(v2.findings.map((f) => f.detail)).toContain(
        'substitution for R2: "chosen" is "100 MΩ" but the entry carries value "100 mΩ"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );

      const Rword = { ref: 'R3', value: '100mOhm', group: 'Power', package: '0603' };
      const v3 = await validate(
        manifest([Rword], {
          substitutions: [{ ref: 'R3', wanted: '100mOhm', chosen: '100MOhm', reason: 'milli vs mega Ohm spelling' }],
        }),
      );
      expect(v3.findings.map((f) => f.detail)).toContain(
        'substitution for R3: "chosen" is "100MOhm" but the entry carries value "100mOhm"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );

      // Explicit code points: U+03A9 (GREEK CAPITAL LETTER OMEGA) and U+2126 (OHM SIGN)
      const OMEGA_03A9 = '\u03A9';
      const OHM_2126 = '\u2126';
      expect(OMEGA_03A9.charCodeAt(0)).toBe(0x03a9);
      expect(OHM_2126.charCodeAt(0)).toBe(0x2126);

      // Manifest validation for U+2126 OHM SIGN
      const R2126 = { ref: 'R4', value: `100m${OHM_2126}`, group: 'Power', package: '0603' };
      const v4 = await validate(
        manifest([R2126], {
          substitutions: [{ ref: 'R4', wanted: `100m${OHM_2126}`, chosen: `100M${OHM_2126}`, reason: 'milli vs mega U+2126' }],
        }),
      );
      expect(v4.findings.map((f) => f.detail)).toContain(
        `substitution for R4: "chosen" is "100M${OHM_2126}" but the entry carries value "100m${OHM_2126}"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow`,
      );

      const R2126Space = { ref: 'R5', value: `100 m${OHM_2126}`, group: 'Power', package: '0603' };
      const v5 = await validate(
        manifest([R2126Space], {
          substitutions: [{ ref: 'R5', wanted: `100 m${OHM_2126}`, chosen: `100 M${OHM_2126}`, reason: 'milli vs mega with space U+2126' }],
        }),
      );
      expect(v5.findings.map((f) => f.detail)).toContain(
        `substitution for R5: "chosen" is "100 M${OHM_2126}" but the entry carries value "100 m${OHM_2126}"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow`,
      );
    });

    it('distinguishes SI prefix case in substitutionCarriesChosen helper across spelling and spacing variants', () => {
      const OMEGA_03A9 = '\u03A9';
      const OHM_2126 = '\u2126';
      expect(OMEGA_03A9.charCodeAt(0)).toBe(0x03a9);
      expect(OHM_2126.charCodeAt(0)).toBe(0x2126);

      // Rejection: milli vs mega variations with explicit code points U+03A9 and U+2126
      expect(substitutionCarriesChosen({ value: `100m${OMEGA_03A9}` }, `100M${OMEGA_03A9}`)).toBe(false);
      expect(substitutionCarriesChosen({ value: `100 m${OMEGA_03A9}` }, `100 M${OMEGA_03A9}`)).toBe(false);
      expect(substitutionCarriesChosen({ value: `100m${OHM_2126}` }, `100M${OHM_2126}`)).toBe(false);
      expect(substitutionCarriesChosen({ value: `100 m${OHM_2126}` }, `100 M${OHM_2126}`)).toBe(false);
      expect(substitutionCarriesChosen({ value: `100m${OHM_2126}` }, `100M${OMEGA_03A9}`)).toBe(false);
      expect(substitutionCarriesChosen({ value: `100m${OMEGA_03A9}` }, `100M${OHM_2126}`)).toBe(false);
      expect(substitutionCarriesChosen({ value: '100mOhm' }, '100MOhm')).toBe(false);
      expect(substitutionCarriesChosen({ value: '100mohm' }, '100Mohm')).toBe(false);
      expect(substitutionCarriesChosen({ value: '100 mOhm' }, '100 MOhm')).toBe(false);
      expect(substitutionCarriesChosen({ value: '100m' }, '100M')).toBe(false);
      expect(substitutionCarriesChosen({ value: '100 m' }, '100 M')).toBe(false);
      expect(substitutionCarriesChosen({ value: `100m${OHM_2126}` }, `100M${OHM_2126} 1%`)).toBe(false);

      // Acceptance: legitimate equivalent resistance spellings (same SI multiplier)
      expect(substitutionCarriesChosen({ value: `100m${OHM_2126}` }, `100m${OMEGA_03A9}`)).toBe(true);
      expect(substitutionCarriesChosen({ value: `100m${OMEGA_03A9}` }, `100m${OHM_2126}`)).toBe(true);
      expect(substitutionCarriesChosen({ value: `100m${OHM_2126}` }, '100mohm')).toBe(true);
      expect(substitutionCarriesChosen({ value: `100 m${OHM_2126}` }, '100 mohm')).toBe(true);
      expect(substitutionCarriesChosen({ value: `100 m${OHM_2126}` }, '100 mOhm')).toBe(true);
      expect(substitutionCarriesChosen({ value: `100M${OHM_2126}` }, `100M${OMEGA_03A9}`)).toBe(true);
      expect(substitutionCarriesChosen({ value: `100M${OMEGA_03A9}` }, `100M${OHM_2126}`)).toBe(true);
      expect(substitutionCarriesChosen({ value: `100M${OHM_2126}` }, '100Mohm')).toBe(true);
      expect(substitutionCarriesChosen({ value: `100 M${OHM_2126}` }, '100 Mohm')).toBe(true);
      expect(substitutionCarriesChosen({ value: `100 M${OHM_2126}` }, '100 MOhm')).toBe(true);
      expect(substitutionCarriesChosen({ value: '100m' }, '100 m')).toBe(true);
      expect(substitutionCarriesChosen({ value: '100M' }, '100 M')).toBe(true);
      expect(substitutionCarriesChosen({ value: `10k${OHM_2126}` }, '10kohm')).toBe(true);
      expect(substitutionCarriesChosen({ value: `10 k${OHM_2126}` }, '10 kohm')).toBe(true);

      // Non-prefix words are not falsely extracted as m/M prefix
      expect(getSiPrefixM('100 ohm')).toBeNull();
      expect(getSiPrefixM(`100 ${OMEGA_03A9}`)).toBeNull();
      expect(getSiPrefixM(`100 ${OHM_2126}`)).toBeNull();
      expect(getSiPrefixM(`100${OHM_2126}`)).toBeNull();
      expect(getSiPrefixM('MCU8')).toBeNull();
      expect(getSiPrefixM('MAX3232')).toBeNull();
    });

    it('rejects a chosen symbol name with conflicting canonical MPN', async () => {
      const LDO = {
        ref: 'U2',
        value: 'TLV70233DBVR',
        group: 'Power',
        libId: 'Regulator_Linear:TLV70012_SOT23-5',
        footprint: 'Package_TO_SOT_SMD:SOT-23-5',
        mpn: 'TLV70233DBVR',
      };
      const v = await validate(
        manifest([LDO], {
          substitutions: [{ ref: 'U2', wanted: 'MIC5365-3.3', chosen: 'TLV70012_SOT23-5', reason: 'symbol name mismatch' }],
        }),
      );
      expect(v.findings.map((f) => f.detail)).toContain(
        'substitution for U2: "chosen" is "TLV70012_SOT23-5" but the entry carries value "TLV70233DBVR", mpn "TLV70233DBVR"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });

    it('rejects descriptive extensions that happen to contain another real value (e.g. 10k vs 10k5, 1k vs 1k2, 0 vs 0.1uF)', async () => {
      const R10k = { ref: 'R1', value: '10k', group: 'Power', package: '0603' };
      const v1 = await validate(
        manifest([R10k], {
          substitutions: [{ ref: 'R1', wanted: '9.1k', chosen: '10k5', reason: '10.5k resistor' }],
        }),
      );
      expect(v1.findings.map((f) => f.detail)).toContain(
        'substitution for R1: "chosen" is "10k5" but the entry carries value "10k"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );

      const R1k = { ref: 'R2', value: '1k', group: 'Power', package: '0603' };
      const v2 = await validate(
        manifest([R1k], {
          substitutions: [{ ref: 'R2', wanted: '1k', chosen: '1k2', reason: '1.2k resistor' }],
        }),
      );
      expect(v2.findings.map((f) => f.detail)).toContain(
        'substitution for R2: "chosen" is "1k2" but the entry carries value "1k"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );

      const R0 = { ref: 'R3', value: '0', group: 'Power', package: '0603' };
      const v3 = await validate(
        manifest([R0], {
          substitutions: [{ ref: 'R3', wanted: '0', chosen: '0.1uF', reason: 'cap' }],
        }),
      );
      expect(v3.findings.map((f) => f.detail)).toContain(
        'substitution for R3: "chosen" is "0.1uF" but the entry carries value "0"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });

    it('accepts legitimate descriptive value substitution (e.g. 10k 1%) and exact MPN substitution', async () => {
      const R10k = { ref: 'R1', value: '10k', group: 'Power', package: '0603', mpn: 'RC0603FR-0710KL' };
      const v1 = await validate(
        manifest([R10k], {
          substitutions: [
            { ref: 'R1', wanted: 'CRCW060310K0FKEA', chosen: 'RC0603FR-0710KL', reason: 'stock shortage' },
          ],
        }),
      );
      expect(v1.findings.filter((f) => f.detail.includes('substitution'))).toHaveLength(0);

      const R10kPassive = { ref: 'R2', value: '10k', group: 'Power', package: '0603' };
      const v2 = await validate(
        manifest([R10kPassive], {
          substitutions: [
            { ref: 'R2', wanted: '10k 0.1%', chosen: '10k 1%', reason: 'tolerance substitution' },
          ],
        }),
      );
      expect(v2.findings.filter((f) => f.detail.includes('substitution'))).toHaveLength(0);
    });

    it('accepts backslash-pipe sequences inside and outside code spans in part and substitution fields', async () => {
      const R1 = { ref: 'R1', value: '`10k\\|1%`', group: 'Power', package: '0603', rationale: 'C:\\tools\\bin | rev' };
      const v1 = await validate(
        manifest([R1], {
          substitutions: [{ ref: 'R1', wanted: '10k', chosen: '`10k\\|1%`', reason: 'matched | `a\\|b`' }],
        }),
      );
      expect(v1.ok).toBe(true);
      expect(v1.findings).toEqual([]);

      const R2 = { ref: 'R2', value: '10k | 1%', group: 'Power', package: '0603' };
      const v2 = await validate(manifest([R2]));
      expect(v2.ok).toBe(true);

      const R3 = { ref: 'R3', value: '`10k\\\\|1%`', group: 'Power', package: '0603' };
      const v3 = await validate(manifest([R3]));
      expect(v3.ok).toBe(true);
    });

    it('accepts rating-bearing substitutions and rejects standalone libId in full manifest validation', async () => {
      const C100n = { ref: 'C1', value: '100nF', group: 'Power', package: '0402' };
      const C10u = { ref: 'C2', value: '10uF', group: 'Power', package: '0603' };
      const R10k = { ref: 'R1', value: '10k', group: 'Power', package: '0603' };
      const vClean = await validate(
        manifest([C100n, C10u, R10k], {
          substitutions: [
            { ref: 'C1', wanted: '100nF 10V', chosen: '100nF 6.3V', reason: 'stock voltage rating' },
            { ref: 'C2', wanted: '10uF 10V X7R', chosen: '10uF 6.3V X5R', reason: 'dielectric and voltage rating' },
            { ref: 'R1', wanted: '10k 0.1%', chosen: '10k 1% 100mW', reason: 'tolerance and power rating' },
          ],
        }),
      );
      expect(vClean.ok).toBe(true);
      expect(vClean.findings).toEqual([]);

      const vLibId = await validate(
        manifest([U1], {
          substitutions: [{ ref: 'U1', wanted: 'DRV8701', chosen: 'CopperMCU:MCU8', reason: 'libId only' }],
        }),
      );
      expect(vLibId.ok).toBe(false);
      expect(vLibId.findings.map((f) => f.detail)).toContain(
        'substitution for U1: "chosen" is "CopperMCU:MCU8" but the entry carries value "MCU8", mpn "MCU8-SOIC"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
      );
    });
  });

  it('caps the listed findings and counts the rest', async () => {
    const parts = [...Array(50)].map((_, i) => ({ ref: `U${i + 1}`, value: 'X', group: 'MCU' }));
    const { manifest: m } = parseManifest(manifest(parts));
    const v = await validatePartsManifest(m!, { symbols, footprints, subsystemsMd: SUBSYSTEMS, maxFindings: 10 });
    expect(v.findings).toHaveLength(10);
    expect(v.omitted).toBe(150 - 10);
    expect(formatManifestFindings(v)).toMatch(/…and 140 more/);
  });

  it('reads headings at every depth, in order', () => {
    expect(subsystemHeadings('# T\n## A\n### A.1\n## B\n')).toEqual(['A', 'A.1', 'B']);
    expect(subsystemHeadings('')).toBeNull();
  });
});

describe('fixture footprints', () => {
  it('are readable where the test put them', async () => {
    await access(path.join(stock, 'Resistor_SMD.pretty', 'R_0603_1608Metric.kicad_mod'));
  });
});

describe('"noPart": a board feature with nothing to buy (AC-19.9)', () => {
  // A mounting hole, a fiducial, a pad test point: on the board, so its symbol,
  // footprint and pads are checked like any part, and exempt from the MPN rule.
  const H1 = { ref: 'H1', value: 'MountingHole', libId: 'CopperConn:Conn_01x03', footprint: 'Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical', group: 'Power' };

  it('validates clean without an mpn', async () => {
    const v = await validate(manifest([{ ...H1, noPart: true }]));
    expect(v.findings.map((f) => f.detail)).toEqual([]);
    expect(v.parts[0]).toMatchObject({ noPart: true, mpn: null });
  });

  it('the missing-mpn finding names the flag, so a description never lands in "mpn"', async () => {
    const v = await validate(manifest([H1]));
    expect(v.findings.map((f) => f.detail).join('\n')).toMatch(/H1: no "mpn".*"noPart": true/);
  });

  it('refuses noPart with an mpn, and noPart with offBoard', async () => {
    const both = await validate(manifest([{ ...H1, noPart: true, mpn: 'NPTH-3.2mm (fab-drilled)' }]));
    expect(both.findings.map((f) => f.detail).join('\n')).toMatch(/H1: "noPart" is true but "mpn" is "NPTH-3.2mm \(fab-drilled\)"/);
    const off = await validate(manifest([{ ref: 'H1', value: 'MountingHole', group: 'Power', offBoard: true, noPart: true }]));
    expect(off.findings.map((f) => f.detail).join('\n')).toMatch(/"offBoard" and "noPart" cannot both be true/);
  });

  it('is still checked against the libraries: a bad footprint is a finding', async () => {
    const v = await validate(manifest([{ ...H1, noPart: true, footprint: 'Connector_PinHeader_2.54mm:Nope' }]));
    expect(v.ok).toBe(false);
    expect(v.findings[0]!.detail).toMatch(/H1: footprint "Connector_PinHeader_2.54mm:Nope"/);
  });

  it('must be a boolean', () => {
    const { manifest: m, findings } = parseManifest(manifest([{ ...H1, noPart: 'yes' }]));
    expect(m).toBeNull();
    expect(findings[0]!.detail).toMatch(/H1: "noPart" must be true or false/);
  });
});

describe('substitution chosen: value plus a rating word', () => {
  it('accepts common ratings after the exact value', () => {
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 6.3V')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10uF' }, '10uF 6.3V X5R')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF X7S')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k ±1%')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 100mW')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1/4W')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 0.25W')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 0.5%')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF C0G')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF NP0')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 50V')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 0.25W')).toBe(true);
    expect(substitutionCarriesChosen({ value: '10k' }, ' 10k   1%   100mW ')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF\t50V')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 6.3v x5r')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF c0g')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF np0')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 50V NPO')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 50V COG')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF COG')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 1kV')).toBe(true);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 2KV')).toBe(true);
  });
  it('still rejects a different value, libId-only match, SI prefix, or arbitrary trailing text', () => {
    expect(substitutionCarriesChosen({ value: '10k' }, '10k5')).toBe(false);
    expect(substitutionCarriesChosen({ value: '1k' }, '1k2 1%')).toBe(false);
    expect(substitutionCarriesChosen({ value: '0' }, '0.1uF')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100M' }, '100m 1%')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100m' }, '100M 1%')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100mΩ' }, '100MΩ 1%')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100k' }, '0')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k', libId: 'Device:R' }, 'Device:R')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 22k')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 0603')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 50V but use 1uF')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1MW')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 1MW')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 100mw')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 0.25w')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1/4w')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% arbitrary')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k arbitrary')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF X5R 1uF')).toBe(false);
    expect(substitutionCarriesChosen({ value: '100nF' }, '100nF 50V X5R invalid')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 100mW 22k')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 22k 100mW')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1%invalid')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1%,')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k 1% 50V.')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, '10k1%')).toBe(false);
    expect(substitutionCarriesChosen({ value: '' }, '1% 100mW')).toBe(false);
    expect(substitutionCarriesChosen({ value: '10k' }, `10k ${'1% '.repeat(20)}22k`)).toBe(false);
  });
  it('enforces complete descriptor sequences in validatePartsManifest', async () => {
    const R1 = { ref: 'R1', value: '10k', group: 'Power', package: '0603' };
    const C1 = { ref: 'C1', value: '10uF', group: 'Power', package: '0603' };

    const ok = await validate(
      manifest([R1, C1], {
        substitutions: [
          { ref: 'R1', wanted: '10k 0402', chosen: '10k 1% 100mW', reason: '0603 stock' },
          { ref: 'C1', wanted: '10uF X7R', chosen: '10uF 6.3V X5R', reason: 'X5R in stock' },
        ],
      }),
    );
    expect(ok.ok).toBe(true);
    expect(ok.findings).toEqual([]);

    const badTrail = await validate(
      manifest([R1], {
        substitutions: [{ ref: 'R1', wanted: '10k', chosen: '10k 1% 22k', reason: 'conflicting value' }],
      }),
    );
    expect(badTrail.ok).toBe(false);
    expect(badTrail.findings.map((f) => f.detail)).toContain(
      'substitution for R1: "chosen" is "10k 1% 22k" but the entry carries value "10k"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
    );

    const badMw = await validate(
      manifest([R1], {
        substitutions: [{ ref: 'R1', wanted: '10k', chosen: '10k 1MW', reason: 'bad power unit' }],
      }),
    );
    expect(badMw.ok).toBe(false);
    expect(badMw.findings.map((f) => f.detail)).toContain(
      'substitution for R1: "chosen" is "10k 1MW" but the entry carries value "10k"; they must agree; after the value, only tolerance, rating or dielectric words (1%, 50V, 1kV, 100mW, 1/4W, X7R, C0G) may follow',
    );
  });
});
