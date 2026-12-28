import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSymbols, pinNets } from '../src/kicad/sexp.js';
import { checkDrift } from '../src/memory/drift.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

const schematic = 'hardware/open-key.kicad_sch';
const shortTable = '| Refdes | Pin | Net |\n|---|---|---|\n';
const scaffoldTable = '| Refdes | Pin | Name | Net | Notes |\n|---|---|---|---|---|\n';

async function checkPinout(markdown: string) {
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    await runInit({ repoRoot: repo });
    await writeFile(path.join(repo, 'docs', 'PINOUT.md'), markdown);
    return await checkDrift(repo, 'docs/', schematic);
  } finally {
    await cleanup();
  }
}

describe('PINOUT.md drift coverage', () => {
  it.each([
    ['a scaffold table with only its header', scaffoldTable],
    ['a three-column table with blank assignment cells', `${shortTable}| U1 | | EN |\n| | 2 | EN |\n`],
  ])('reports %s when the schematic has pins (#582)', async (_name, markdown) => {
    expect(await checkPinout(markdown)).toEqual([
      {
        doc: 'PINOUT.md',
        claim: 'the pin table documents schematic pin assignments',
        actual: 'no pin assignments found in the pin table',
      },
    ]);
  });

  it.each([
    ['a partial pin table', `${shortTable}| U1 | 2 | EN |\n`],
    ['prose without a pin table', '# Pinout\n\nRefer to the connector datasheet.\n'],
    ['columns appearing in separate tables', '| Refdes | Pin |\n|---|---|\n\n| Pin | Net |\n|---|---|\n'],
  ])('preserves %s', async (_name, markdown) => {
    expect(await checkPinout(markdown)).toEqual([]);
  });

  it('preserves the diagnostic for a pin table without a Net column', async () => {
    const mismatches = await checkPinout('| Refdes | Pin |\n|---|---|\n');
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({ doc: 'PINOUT.md', actual: expect.stringContaining('no Net column') });
  });

  it.each([
    ['an empty bootstrap schematic', '', []],
    [
      'a schematic with a pinless mounting hole',
      `(lib_symbols (symbol "Mechanical:MountingHole" (symbol "MountingHole_0_1")))
       (symbol (lib_id "Mechanical:MountingHole") (at 0 0 0) (unit 1)
         (property "Reference" "H1") (property "Value" "MountingHole"))`,
      ['H1'],
    ],
  ])('allows an empty pin table for %s', async (_name, contents, references) => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const schPath = path.join(repo, schematic);
      await writeFile(schPath, `(kicad_sch (version 20250114) ${contents})`);
      await runInit({ repoRoot: repo });
      expect((await listSymbols(schPath)).map(({ ref }) => ref)).toEqual(references);
      expect(await pinNets(schPath)).toEqual([]);
      expect(await checkDrift(repo, 'docs/', schematic)).toEqual([]);
    } finally {
      await cleanup();
    }
  });
});
