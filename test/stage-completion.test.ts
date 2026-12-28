/**
 * Unit tests for the strengthened stage isComplete probes (issue #23).
 *
 * Each probe is exercised against:
 *   1. A false-positive case — scaffold / init template / blank file → false
 *   2. A true-positive case  — real agent-produced content         → true
 *
 * The STAGES array is imported directly so we always test the live contracts,
 * not a copy.
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { STAGES, contractGapDetail, devplanGap } from '../src/commands/create.js';
import { loadConfig, type CopperheadConfig } from '../src/config.js';

/** Return the isComplete function for the named stage (throws if not found). */
function stageNamed(name: string) {
  const s = STAGES.find((x) => x.name === name);
  if (!s) throw new Error(`Stage not found: ${name}`);
  return s.isComplete;
}

/** Create a fresh temp dir, run the callback, then remove it. */
async function withTmpDir(fn: (root: string) => Promise<void>): Promise<void> {
  const dir = path.join(
    os.tmpdir(),
    `copperhead-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const DOCS = 'docs';

// ---------------------------------------------------------------------------
// Stage 1: spec-seed
// ---------------------------------------------------------------------------
describe('spec-seed isComplete', () => {
  it('returns false when SPEC.md has only the init scaffold placeholder (## Budgets + HTML comment)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      // Exact content that `copperhead init` writes
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project — Specification\n\nWhat the device is.\n\n## Budgets\n\n<!-- Add hard budgets here -->\n<!-- - sleep_current_uA: 25 -->\n\n## Assumptions\n\n<!-- Decisions flagged ASSUMED -->\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when SPEC.md has no Budgets section at all', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(path.join(root, DOCS, 'SPEC.md'), '# Spec\n\nNo budgets section.\n', 'utf8');
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when SPEC.md is missing', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when SPEC.md Budgets section contains multi-line HTML comments only', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project\n\n## Budgets\n\n<!--\nAdd hard budgets here\n- sleep_current_uA: 25\n-->\n\n## Assumptions\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when SPEC.md Budgets heading has trailing title text and contains HTML comments only', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project\n\n## 3. Budgets and constraints\n\n<!-- Add hard budgets here -->\n\n## Assumptions\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });

  it('returns true when SPEC.md has a Budgets section with real content lines', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project\n\n## Budgets\n\n- sleep_current_uA: 25\n- peak_current_mA: 500\n\n## Assumptions\n\n- USB-C assumed ASSUMED\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(true);
    });
  });

  // I17: the budgets live under subsections, so the parent heading's own body is
  // empty. Ending the section at the next heading of ANY depth read this fully
  // populated spec as an unfilled placeholder and failed the stage after it had
  // already committed its work.
  it('returns true when the Budgets section carries its content in subsections', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project\n\n## 3. Electrical budgets\n\n### 3.1 Input and rails\n\n| ID | Budget | Value |\n|----|--------|-------|\n| B-1 | VIN | 12 V |\n\n### 3.2 Battery\n\n- charge_current_mA: 500\n\n## 4. Motion requirements\n\n- 90 deg index\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(true);
    });
  });

  it('returns false when the Budgets section holds subheadings but no content', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project\n\n## Budgets\n\n### Power\n\n<!-- TODO -->\n\n### Thermal\n\n## Assumptions\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });

  it('does not let a later sibling section satisfy the Budgets contract', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SPEC.md'),
        `# My Project\n\n## Budgets\n\n<!-- Add hard budgets here -->\n\n## Assumptions\n\n- USB-C assumed ASSUMED\n`,
        'utf8',
      );
      expect(await stageNamed('spec-seed')(root, DOCS)).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Stage 2: architecture
// ---------------------------------------------------------------------------
describe('architecture isComplete', () => {
  it('returns false when SUBSYSTEMS.md does not exist', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      expect(await stageNamed('architecture')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when SUBSYSTEMS.md has only a title heading and no section content', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      // A file with only a top-level heading and blank lines — no prose, no ## sections
      await writeFile(
        path.join(root, DOCS, 'SUBSYSTEMS.md'),
        `# Subsystems\n\n`,
        'utf8',
      );
      expect(await stageNamed('architecture')(root, DOCS)).toBe(false);
    });
  });

  it('returns false for untouched init scaffold SUBSYSTEMS.md output with auto-generated sheet symbol bullets', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      // Exact scaffold output generated by generateDocs() in src/memory/scaffold.ts
      await writeFile(
        path.join(root, DOCS, 'SUBSYSTEMS.md'),
        `# Subsystems\n\nPer-sheet values and reasoning (regulator, charger, RF, ...).\n\n## Sheet hardware\n\n- R1: 10k\n- U1: ESP32\n`,
        'utf8',
      );
      expect(await stageNamed('architecture')(root, DOCS)).toBe(false);
    });
  });

  it('returns false for untouched init scaffold SUBSYSTEMS.md output with unannotated symbol bullets (- U?: / - ?:)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SUBSYSTEMS.md'),
        `# Subsystems\n\nPer-sheet values and reasoning (regulator, charger, RF, ...).\n\n## Sheet hardware\n\n- U?: ESP32\n- ?: 10k\n- R?: 100n\n`,
        'utf8',
      );
      expect(await stageNamed('architecture')(root, DOCS)).toBe(false);
    });
  });

  it('returns true when SUBSYSTEMS.md has at least one section with prose content', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SUBSYSTEMS.md'),
        `# Subsystems\n\n## Power\n\nLDO regulator, 3.3 V output, 300 mA max. Chosen for low quiescent current.\n\n## MCU\n\nESP32-S3 in MINI-1 module for BLE + Wi-Fi.\n`,
        'utf8',
      );
      expect(await stageNamed('architecture')(root, DOCS)).toBe(true);
    });
  });

  it('returns true when SUBSYSTEMS.md has bullet-styled subsystem reasoning lines', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SUBSYSTEMS.md'),
        `# Subsystems\n\n## Power\n\n- Regulator: AP2112, 3.3V/600mA, chosen for low quiescent current\n- Battery: single-cell LiPo, protection via BQ24075\n`,
        'utf8',
      );
      expect(await stageNamed('architecture')(root, DOCS)).toBe(true);
    });
  });

  it('returns true when SUBSYSTEMS.md has voltage-led bullet reasoning lines (- 5V: / - 12V:)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'SUBSYSTEMS.md'),
        `# Subsystems\n\n## Power\n\n- 5V: regulated rail from AP2112 LDO\n- 12V: input rail, fused\n`,
        'utf8',
      );
      expect(await stageNamed('architecture')(root, DOCS)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Stage 3: part-selection
// ---------------------------------------------------------------------------
describe('part-selection isComplete', () => {
  it('returns false when BOM.md does not exist', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      expect(await stageNamed('part-selection')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when BOM.md has no table rows', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(path.join(root, DOCS, 'BOM.md'), '# Bill of Materials\n\nEmpty.\n', 'utf8');
      expect(await stageNamed('part-selection')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when all BOM rows have UNVERIFIED MPNs (init scaffold)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      // Exact scaffold output from bomTable() in scaffold.ts
      await writeFile(
        path.join(root, DOCS, 'BOM.md'),
        `# Bill of Materials\n\n| Refdes | Value | Footprint | MPN | Rationale |\n|---|---|---|---|---|\n| R1 | 10k | R_0603 | UNVERIFIED | extracted from schematic by copperhead init |\n| U1 | ESP32 | ESP32-S3-MINI-1 | UNVERIFIED | extracted from schematic by copperhead init |\n`,
        'utf8',
      );
      expect(await stageNamed('part-selection')(root, DOCS)).toBe(false);
    });
  });

  it('returns true when at least one BOM row has a real (non-UNVERIFIED) MPN', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'BOM.md'),
        `# Bill of Materials\n\n| Refdes | Value | Footprint | MPN | Rationale |\n|---|---|---|---|---|\n| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | standard 1% bias |\n| U1 | ESP32 | RF_Module:ESP32-S3-WROOM-1 | ESP32-S3-WROOM-1-N8 | BLE + Wi-Fi module |\n`,
        'utf8',
      );
      expect(await stageNamed('part-selection')(root, DOCS)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Stage 6: outputs
// ---------------------------------------------------------------------------
describe('outputs isComplete', () => {
  it('returns false when outputs/ does not exist', async () => {
    await withTmpDir(async (root) => {
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when outputs/ exists but is empty (failed export run)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, 'outputs'), { recursive: true });
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when outputs/ contains only non-Gerber files', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, 'outputs'), { recursive: true });
      await writeFile(path.join(root, 'outputs', 'BOM.csv'), 'ref,mpn\nR1,RC0603\n', 'utf8');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when outputs/ contains only a .drl drill file (no Gerbers)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, 'outputs'), { recursive: true });
      await writeFile(path.join(root, 'outputs', 'board.drl'), 'M48\n', 'utf8');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  const put = async (root: string, rel: string): Promise<void> => {
    await mkdir(path.dirname(path.join(root, 'outputs', rel)), { recursive: true });
    await writeFile(path.join(root, 'outputs', rel), 'x\n', 'utf8');
  };

  it('returns false for a half-finished export: Gerbers and drill but no outline or SVG', async () => {
    await withTmpDir(async (root) => {
      await put(root, 'gerbers/board-F_Cu.gbr');
      await put(root, 'gerbers/board.drl');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  it('returns false for a lone Gerber (the old gate accepted this)', async () => {
    await withTmpDir(async (root) => {
      await put(root, 'board.gtl');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  it('returns true when the export marker is there', async () => {
    await withTmpDir(async (root) => {
      await put(root, '.export-complete');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(true);
    });
  });

  it('returns false when a second export started and was stopped, though a whole package of the first export is still there', async () => {
    await withTmpDir(async (root) => {
      await put(root, 'gerbers/board-F_Cu.gbr');
      await put(root, 'gerbers/board.drl');
      await put(root, 'outline.dxf');
      await put(root, 'board.svg');
      await put(root, '.export-started');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(false);
    });
  });

  it('returns true without a marker when the package holds Gerbers, drill, outline and SVG (an older project)', async () => {
    await withTmpDir(async (root) => {
      await put(root, 'gerbers/board-F_Cu.gbr');
      await put(root, 'gerbers/board.drl');
      await put(root, 'outline.dxf');
      await put(root, 'board.svg');
      expect(await stageNamed('outputs')(root, DOCS)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Stage 7: firmware
// ---------------------------------------------------------------------------
describe('firmware isComplete', () => {
  it('returns false when firmware/ does not exist', async () => {
    await withTmpDir(async (root) => {
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when firmware/ exists but is empty', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, 'firmware'), { recursive: true });
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns true when firmware/ contains a .h file (pins.h)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, 'firmware'), { recursive: true });
      await writeFile(path.join(root, 'firmware', 'pins.h'), '#pragma once\n#define PIN_LED 2\n', 'utf8');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(true);
    });
  });

  it('returns true when firmware/ contains a .py file (MicroPython)', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, 'firmware'), { recursive: true });
      await writeFile(path.join(root, 'firmware', 'main.py'), 'import machine\n', 'utf8');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(true);
    });
  });
});

// A board with no programmable part completes stage 7 on a "# No firmware"
// README, and only when the schematic shows it (#377).
describe('firmware isComplete: no programmable part', () => {
  const NO_FW = '# No firmware\n\nThis board has no MCU: docs/SPEC.md and docs/SUBSYSTEMS.md record it as deliberate.\n';

  /** A project whose schematic places one symbol per lib_id. */
  async function project(root: string, libIds: string[]): Promise<void> {
    await mkdir(path.join(root, '.copperhead'), { recursive: true });
    await writeFile(path.join(root, '.copperhead', 'config.json'), JSON.stringify({ schematic: 'board.kicad_sch', docs: DOCS }), 'utf8');
    const symbols = libIds
      .map((id, i) => `  (symbol (lib_id "${id}") (at ${i * 10} 0 0) (unit 1) (uuid "u${i}")\n    (property "Reference" "X${i + 1}" (at 0 0 0))\n    (property "Value" "v" (at 0 0 0)))`)
      .join('\n');
    await writeFile(path.join(root, 'board.kicad_sch'), `(kicad_sch (version 20231120) (generator "test")\n  (lib_symbols)\n${symbols}\n)\n`, 'utf8');
  }

  async function readme(root: string, text: string): Promise<void> {
    await mkdir(path.join(root, 'firmware'), { recursive: true });
    await writeFile(path.join(root, 'firmware', 'README.md'), text, 'utf8');
  }

  const firmwarePrompt = (): string => STAGES.find((x) => x.name === 'firmware')!.prompt('brief', 'docs/');

  const PASSIVE = ['Device:R', 'Device:R', 'Device:Polyfuse', 'Device:LED', 'Connector:USB_C_Receptacle_PowerOnly_6P', 'Connector_Generic:Conn_02x02_Odd_Even', 'Mechanical:MountingHole', 'power:GND'];

  it('returns true for a passive board with a "# No firmware" README', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(true);
    });
  });

  it('accepts CRLF and a leading blank line', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, `\r\n${NO_FW.replace(/\n/g, '\r\n')}`);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(true);
    });
  });

  it('returns false for a passive board without the README', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await mkdir(path.join(root, 'firmware'), { recursive: true });
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when the README states no reason', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, '# No firmware\n\n<!-- why -->\n');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when the README does not begin with "# No firmware"', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, '# Firmware\n\nNo firmware here: no MCU.\n');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when a stock MCU is on the schematic', async () => {
    await withTmpDir(async (root) => {
      await project(root, [...PASSIVE, 'MCU_Microchip_ATtiny:ATtiny85-20S']);
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when a part comes from a project library, so an unknown part never waives firmware', async () => {
    await withTmpDir(async (root) => {
      await project(root, [...PASSIVE, 'fixture:ESP32-S3-MINI']);
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false with no schematic to read', async () => {
    await withTmpDir(async (root) => {
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when the schematic has no parts', async () => {
    await withTmpDir(async (root) => {
      await project(root, ['power:GND']);
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  // Stock analog libraries hold nothing programmable either (#409 review).
  it.each([
    'Amplifier_Operational:LM358',
    'Amplifier_Instrumentation:INA128',
    'Comparator:LM393',
    'Reference_Voltage:LM4040DBZ-2.5',
    'Relay:G5LE-1',
    'Timer:TLC555xD',
  ])('returns true for an analog board with %s and a "# No firmware" README', async (libId) => {
    await withTmpDir(async (root) => {
      await project(root, [...PASSIVE, libId]);
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(true);
    });
    // the stage-7 prompt names every library the gate accepts, so the model knows the waiver applies
    expect(firmwarePrompt()).toContain(libId.split(':')[0]);
  });

  it('the stage-7 prompt tells the model how to write the waiver', () => {
    expect(firmwarePrompt()).toContain('# No firmware');
  });

  it('returns false for a real-time clock, which Timer does not cover', async () => {
    await withTmpDir(async (root) => {
      await project(root, [...PASSIVE, 'Timer_RTC:DS3231M']);
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when config.json names a schematic file that does not exist', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, '.copperhead'), { recursive: true });
      await writeFile(path.join(root, '.copperhead', 'config.json'), JSON.stringify({ schematic: 'missing.kicad_sch', docs: DOCS }), 'utf8');
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when the root sheet points to a missing sub-sheet, which may hold the MCU', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      const sch = path.join(root, 'board.kicad_sch');
      await writeFile(
        sch,
        (await readFile(sch, 'utf8')).replace(
          /\)\n$/,
          '  (sheet (at 0 0) (size 10 10) (uuid "s1")\n    (property "Sheetname" "mcu" (at 0 0 0))\n    (property "Sheetfile" "mcu.kicad_sch" (at 0 0 0)))\n)\n',
        ),
        'utf8',
      );
      await readme(root, NO_FW);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false for an empty or whitespace-only README', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, '');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
      await readme(root, '  \n\t\n');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when the only thing below the heading is a multi-line HTML comment', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, '# No firmware\n\n<!--\nwhy goes here\n-->\n');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when the only thing below the heading is an unclosed HTML comment', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, '# No firmware\n\n<!-- TODO: why');
      expect(await stageNamed('firmware')(root, DOCS)).toBe(false);
    });
  });

  it('ignores an HTML comment above the heading', async () => {
    await withTmpDir(async (root) => {
      await project(root, PASSIVE);
      await readme(root, `<!-- generated by stage 7 -->\n${NO_FW}`);
      expect(await stageNamed('firmware')(root, DOCS)).toBe(true);
    });
  });

  it('the failure detail names each part outside the waiver list', async () => {
    await withTmpDir(async (root) => {
      await project(root, [...PASSIVE, 'fixture:ESP32-S3-MINI']);
      await readme(root, NO_FW);
      const detail = await contractGapDetail('firmware', root, await loadConfig(root));
      expect(detail).toContain('fixture:ESP32-S3-MINI');
      expect(detail).toContain('outside the waiver list');
      expect(detail).not.toContain('Device:R');
    });
  });

  it('the failure detail says when no schematic with parts could be read', async () => {
    await withTmpDir(async (root) => {
      await readme(root, NO_FW);
      const detail = await contractGapDetail('firmware', root, await loadConfig(root));
      expect(detail).toContain('no schematic with parts could be read');
    });
  });
});

// ---------------------------------------------------------------------------
// Stage 8: devplan
// ---------------------------------------------------------------------------
describe('devplan isComplete', () => {
  it('returns false when DEVPLAN.md does not exist', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when DEVPLAN.md exists but is blank', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(path.join(root, DOCS, 'DEVPLAN.md'), '', 'utf8');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when DEVPLAN.md has only headings and no prose', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'DEVPLAN.md'),
        `# Development Plan\n\n## Bring-up steps\n\n## Test points\n`,
        'utf8',
      );
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
    });
  });

  it('returns false when DEVPLAN.md contains only the stage-7 firmware note', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'DEVPLAN.md'),
        '# DEVPLAN\n\n## Firmware: none, by design\n\nThe schematic has no programmable part.\n',
        'utf8',
      );
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
    });
  });

  it('returns true when the stage-7 note is followed by a bring-up section', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'DEVPLAN.md'),
        '# DEVPLAN\n\n## Firmware: none, by design\n\nThe schematic has no programmable part.\n\n## Bring-up steps\n\n1. Power on and measure the 3.3 V rail.\n',
        'utf8',
      );
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
    });
  });

  it('detects a bring-up section with CRLF line endings', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'DEVPLAN.md'),
        '# DEVPLAN\r\n\r\n## Firmware: none, by design\r\n\r\nThe schematic has no programmable part.\r\n\r\n## Bring up\r\n\r\n1. Power on and measure the 3.3 V rail.\r\n',
        'utf8',
      );
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
    });
  });

  it('returns true when DEVPLAN.md has at least one section with content', async () => {
    await withTmpDir(async (root) => {
      await mkdir(path.join(root, DOCS), { recursive: true });
      await writeFile(
        path.join(root, DOCS, 'DEVPLAN.md'),
        `# Development Plan\n\n## Bring-up steps\n\n1. Power on — measure 3.3 V rail.\n2. Flash firmware via USB-C.\n\n## Test points\n\nTP1: 3.3 V rail. TP2: GND.\n`,
        'utf8',
      );
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
    });
  });
});

describe('devplan bring-up heading and failure detail (#378)', () => {
  const write = async (root: string, text: string) => {
    await mkdir(path.join(root, DOCS), { recursive: true });
    await writeFile(path.join(root, DOCS, 'DEVPLAN.md'), text, 'utf8');
  };

  it('accepts a bring-up heading written with a Unicode hyphen', async () => {
    await withTmpDir(async (root) => {
      for (const hyphen of ['\u2010', '\u2011', '\u2013']) {
        await write(root, `# DEVPLAN\n\n## Bring${hyphen}up\n\n1. Measure the 3.3 V rail.\n`);
        expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
      }
    });
  });

  it('names the missing heading when the section is bold text or named otherwise', async () => {
    await withTmpDir(async (root) => {
      const missing = 'docs/DEVPLAN.md has no "## Bring-up" heading';
      await write(root, '# DEVPLAN\n\n**Bring-up**\n\n1. Measure the 3.3 V rail.\n');
      expect(await devplanGap(root, DOCS)).toContain(missing);
      await write(root, '# DEVPLAN\n\n## Power-on sequence\n\n1. Measure the 3.3 V rail.\n');
      expect(await devplanGap(root, DOCS)).toContain(missing);
    });
  });

  it('names the absent file and the empty section', async () => {
    await withTmpDir(async (root) => {
      expect(await devplanGap(root, DOCS)).toBe('docs/DEVPLAN.md does not exist');
      await write(root, '# DEVPLAN\n\n## Bring-up\n');
      expect(await devplanGap(root, DOCS)).toBe('docs/DEVPLAN.md has a "## Bring-up" heading with nothing under it');
      await write(root, '# DEVPLAN\n\n## Bring-up\n\n1. Measure the 3.3 V rail.\n');
      expect(await devplanGap(root, DOCS)).toBeNull();
    });
  });

  it('returns false when the only bring-up "heading" is a comment in a fenced stage-7 snippet', async () => {
    await withTmpDir(async (root) => {
      for (const fence of ['```', '~~~']) {
        await write(
          root,
          `# DEVPLAN\n\n## Firmware: not compiled here\n\nThe vendor toolchain is not installed:\n\n${fence}sh\n# bring up the toolchain first\nidf.py build\n${fence}\n`,
        );
        expect(await stageNamed('devplan')(root, DOCS), fence).toBe(false);
      }
    });
  });

  it('returns false when the bring-up heading is empty and the content belongs to another section', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Firmware: none, by design\n\nThe schematic has no programmable part.\n\n## Bring-up\n\n## Risks\n\nThe LDO may run hot.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
      expect(await devplanGap(root, DOCS)).toBe('docs/DEVPLAN.md has a "## Bring-up" heading with nothing under it');
    });
  });

  it('counts content under a subheading of the bring-up section, and a fenced snippet inside it', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Bring-up\n\n### Power\n\n1. Measure the 3.3 V rail.\n\n## Risks\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
      await write(root, '# DEVPLAN\n\n## Bring-up\n\n```sh\n# meter the 3.3 V rail first\n```\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
    });
  });

  it('names a code fence the document never closes when it hides the bring-up heading', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Firmware: not compiled here\n\n```sh\nidf.py build\n\n## Bring-up\n\n1. Measure the 3.3 V rail.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
      expect(await devplanGap(root, DOCS)).toBe(
        'docs/DEVPLAN.md has a code fence opened at line 5 that is never closed, so everything after it (including any "## Bring-up") reads as code',
      );
    });
  });

  it('closes a fence with a longer one, but not with a line that has text after the fence', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n```sh\n# bring up the toolchain\n`````\n\n## Bring-up\n\n1. Measure the 3.3 V rail.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
      // "```sh" opens a fence; inside one it is code, not a close, so the fence stays open
      await write(root, '# DEVPLAN\n\n```\nidf.py build\n```sh\n\n## Bring-up\n\n1. Measure the 3.3 V rail.\n');
      expect(await devplanGap(root, DOCS)).toBe(
        'docs/DEVPLAN.md has a code fence opened at line 3 that is never closed, so everything after it (including any "## Bring-up") reads as code',
      );
    });
  });

  it('returns true when a stage-7 line starts with an inline ``` code span (not a fence)', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Firmware: not compiled here\n\n```idf.py build``` needs ESP-IDF.\n\n## Bring-up\n\n1. Measure the 3.3 V rail.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
    });
  });

  it('returns false when the bring-up section holds only a thematic break or an HTML comment', async () => {
    await withTmpDir(async (root) => {
      for (const filler of ['---', '<!-- steps go here -->']) {
        await write(root, `## Bring-up\n\n${filler}\n\n## Risks\n\n- none\n`);
        expect(await stageNamed('devplan')(root, DOCS), filler).toBe(false);
        expect(await devplanGap(root, DOCS), filler).toBe('docs/DEVPLAN.md has a "## Bring-up" heading with nothing under it');
      }
    });
  });

  it('keeps a fence open on a closer of the other character or a shorter run', async () => {
    await withTmpDir(async (root) => {
      const missing = 'docs/DEVPLAN.md has no "## Bring-up" heading';
      // a ~~~ line inside a backtick fence, and a ``` line inside a ```` fence, close nothing
      for (const doc of ['# DEVPLAN\n\n```sh\n~~~\n# bring up the toolchain\n```\n', '# DEVPLAN\n\n````sh\n```\n# bring up the toolchain\n````\n']) {
        await write(root, doc);
        expect(await stageNamed('devplan')(root, DOCS), doc).toBe(false);
        expect(await devplanGap(root, DOCS), doc).toContain(missing);
      }
    });
  });

  it('a bare "##" line is an empty heading that ends the bring-up section', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Bring-up\n\n##\n\n1. Measure the 3.3 V rail.\n');
      expect(await devplanGap(root, DOCS)).toBe('docs/DEVPLAN.md has a "## Bring-up" heading with nothing under it');
    });
  });

  it('the stage failure detail names the missing heading', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n**Bring-up**\n\n1. Measure the 3.3 V rail.\n');
      const config = { docs: DOCS } as CopperheadConfig;
      expect(await contractGapDetail('devplan', root, config)).toBe(
        'the devplan contract is not met: docs/DEVPLAN.md has no "## Bring-up" heading (a Markdown heading line; bold text or another section name does not count)',
      );
    });
  });

  it('the stage prompt asks for the heading the check requires, at the configured path', () => {
    const devplan = STAGES.find((s) => s.name === 'devplan')!;
    const prompt = devplan.prompt('brief', 'docs/');
    expect(prompt).toContain('Write docs/DEVPLAN.md (or, if it already exists, add to it with edit_file, keeping what is there)');
    expect(prompt).toContain('with a "## Bring-up" section');
    expect(devplan.prompt('brief', 'design/notes')).toContain('design/notes/DEVPLAN.md');
  });
});

describe('devplan: the stage-7 note, placeholders and comments are not bring-up (#378)', () => {
  const write = async (root: string, text: string) => {
    await mkdir(path.join(root, DOCS), { recursive: true });
    await writeFile(path.join(root, DOCS, 'DEVPLAN.md'), text, 'utf8');
  };
  const empty = 'docs/DEVPLAN.md has a "## Bring-up" heading with nothing under it';

  it('returns false when the stage-7 note is the bring-up heading itself', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Firmware bring-up: not compiled here\n\nThe vendor toolchain is not installed.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
      expect(await devplanGap(root, DOCS)).toBe(
        'docs/DEVPLAN.md has no "## Bring-up" section: the heading "Firmware bring-up: not compiled here" carries stage 7\'s "not compiled here" note, so it does not count; put the bring-up steps under a plain "## Bring-up" heading',
      );
    });
  });

  it('names the stage-7 note in a bring-up heading that has real steps under it', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Bring-up (firmware not compiled here)\n\n1. Meter 3V3.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
      expect(await devplanGap(root, DOCS)).toBe(
        'docs/DEVPLAN.md has no "## Bring-up" section: the heading "Bring-up (firmware not compiled here)" carries stage 7\'s "not compiled here" note, so it does not count; put the bring-up steps under a plain "## Bring-up" heading',
      );
    });
  });

  it('returns false when the only line under a bring-up heading is the stage-7 note', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Firmware bring-up\n\nNot compiled here: the vendor toolchain is not installed.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(false);
      expect(await devplanGap(root, DOCS)).toBe(empty);
    });
  });

  it('returns true when a bring-up section holds a real step beside the stage-7 note', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n## Firmware bring-up\n\n1. Measure the 3.3 V rail.\n\nFirmware not compiled here.\n');
      expect(await stageNamed('devplan')(root, DOCS)).toBe(true);
    });
  });

  it('the stage-7 prompt puts the note under "## Firmware build status", not a bring-up heading', () => {
    const firmware = STAGES.find((s) => s.name === 'firmware')!;
    const prompt = firmware.prompt('brief', 'docs');
    expect(prompt).toContain('note "not compiled here" explicitly in DEVPLAN.md under a "## Firmware build status" heading');
    expect(prompt).toContain('never under a heading that names bring-up');
  });

  it('returns the empty-section detail when the bring-up section holds only a placeholder or an empty fence', async () => {
    await withTmpDir(async (root) => {
      for (const doc of ['## Bring-up\n\nTBD\n', '## Bring-up\n\n-\n', '## Bring-up\n\n```\n```\n', '## Bring-up\n\n- TODO\n\n...\n']) {
        await write(root, doc);
        expect(await stageNamed('devplan')(root, DOCS), doc).toBe(false);
        expect(await devplanGap(root, DOCS), doc).toBe(empty);
      }
    });
  });

  it('returns false when the bring-up heading sits inside an HTML comment', async () => {
    await withTmpDir(async (root) => {
      for (const doc of ['# DEVPLAN\n\n<!--\n## Bring-up\n-->\n', '# DEVPLAN\n\n<!--\n## Bring-up\n-->\n\nRisks: the LDO may run hot.\n']) {
        await write(root, doc);
        expect(await stageNamed('devplan')(root, DOCS), doc).toBe(false);
        expect(await devplanGap(root, DOCS), doc).toContain('docs/DEVPLAN.md has no "## Bring-up" heading');
      }
    });
  });

  it('keeps the unclosed-fence line number right after a multi-line comment', async () => {
    await withTmpDir(async (root) => {
      await write(root, '# DEVPLAN\n\n<!--\nnotes\n-->\n\n```sh\nidf.py build\n\n## Bring-up\n\n1. Measure the 3.3 V rail.\n');
      expect(await devplanGap(root, DOCS)).toBe(
        'docs/DEVPLAN.md has a code fence opened at line 7 that is never closed, so everything after it (including any "## Bring-up") reads as code',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Stage 4: schematic — legibility joins the contract (AC-16.22)
// ---------------------------------------------------------------------------
describe('schematic isComplete: legibility gate', () => {
  it('error-severity findings keep the stage active; a clean sheet completes', async () => {
    const { tempFixtureRepo } = await import('./helpers.js');
    const { runInit } = await import('../src/memory/scaffold.js');
    const { readFile, writeFile: wf } = await import('node:fs/promises');
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo });
      // the fixture's caption must name a documented subsystem
      const subsPath = path.join(repo, 'docs', 'SUBSYSTEMS.md');
      await wf(subsPath, (await readFile(subsPath, 'utf8')) + '\n## Keyer\n\nKey input block.\n', 'utf8');
      const isComplete = stageNamed('schematic');
      expect(await isComplete(repo, DOCS)).toBe(true);

      // strip the group box: every symbol becomes ungrouped (error severity),
      // while symbols, drift, and ERC stay green — only legibility blocks now
      const schPath = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const sch = await readFile(schPath, 'utf8');
      const stripped = sch.replace(/  \(rectangle \(start 76 84\)[\s\S]*?\n  \)\n/, '');
      expect(stripped).not.toBe(sch);
      await wf(schPath, stripped, 'utf8');
      expect(await isComplete(repo, DOCS)).toBe(false);
    } finally {
      await cleanup();
    }
  }, 60000);
});
