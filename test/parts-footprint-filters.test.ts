import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parseManifest, MANIFEST_VERSION } from '../src/kicad/parts/manifest.js';
import { validatePartsManifest, formatManifestFindings } from '../src/kicad/parts/validate.js';
import { SymbolSource } from '../src/kicad/draft/symsource.js';
import { FootprintResolver } from '../src/kicad/footprints.js';

// AC-19.2: a footprint outside the symbol's own `ki_fp_filters` is noted, never
// refused. Pads alone cannot tell a 1x1 mm package from a 2x2 mm one.

const prop = (key: string, value: string): string => `(property "${key}" "${value}" (at 0 0 0))`;
const pin = (n: string): string => `(pin passive line (at 0 0 0) (length 2.54) (name "~") (number "${n}"))`;
const props = (footprint: string, filters: string): string =>
  [prop('Reference', 'U'), prop('Footprint', footprint), filters ? prop('ki_fp_filters', filters) : ''].join('\n');
const base = (name: string, footprint: string, filters: string): string =>
  `(symbol "${name}" ${props(footprint, filters)} (symbol "${name}_1_1" ${pin('1')} ${pin('2')}))`;
const derived = (name: string, from: string, own: string): string => `(symbol "${name}" (extends "${from}") ${own})`;

const SYMBOLS = [
  base('Sensor', 'Pkg:DFN_2x2mm', 'Sensirion?DFN*2x2mm*'),
  base('Qualified', '', 'Pkg:dfn*1x1MM'),
  base('Unfiltered', '', ''),
  base('OffFilter', 'Pkg:DFN_1x1mm', 'SOT?23*'),
  base('Missing', 'Gone:Nowhere', 'SOT?23*'),
  derived('OwnFilters', 'Sensor', props('Pkg:DFN_1x1mm', 'DFN*1x1mm*')),
  derived('Inherits', 'Sensor', prop('Reference', 'U')),
  base('Hostile', '', `${'*a'.repeat(6)}*b`),
  base('Dotted', '', 'DFN.2x2mm'),
];

const LONG_NAME = 'a'.repeat(60);

const FOOTPRINTS = ['DFN_1x1mm', 'DFN_2x2mm', 'Sensirion_DFN-2_2x2mm', 'a'.repeat(60)];

let root: string;
let repo: string;
let footprints: FootprintResolver;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'copperhead-fpfilter-'));
  repo = path.join(root, 'repo');
  const pretty = path.join(root, 'fp', 'Pkg.pretty');
  await mkdir(repo);
  await mkdir(pretty, { recursive: true });
  await mkdir(path.join(root, 'sym'));
  for (const name of FOOTPRINTS) {
    const pads = ['1', '2'].map((n) => `(pad "${n}" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))`).join(' ');
    await writeFile(path.join(pretty, `${name}.kicad_mod`), `(footprint "${name}" (layer "F.Cu") ${pads})\n`);
  }
  await writeFile(path.join(root, 'sym', 'Filt.kicad_sym'), `(kicad_symbol_lib (version 20231120) (generator "test")\n${SYMBOLS.join('\n')}\n)\n`);
  footprints = await FootprintResolver.create({ projectDir: repo, stockDirs: [path.join(root, 'fp')], global: false, kicadMajor: null, env: {} });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function check(symbol: string, footprint: string, dirs = [path.join(root, 'sym')], projectRoot = repo) {
  const entry = { ref: 'U1', value: symbol, libId: `Filt:${symbol}`, footprint: `Pkg:${footprint}`, mpn: 'X', group: 'MCU' };
  const { manifest } = parseManifest(JSON.stringify({ version: MANIFEST_VERSION, parts: [entry] }));
  // A new source each time: the second call reads past the copy the first one vendored.
  const symbols = new SymbolSource(projectRoot, dirs);
  return validatePartsManifest(manifest!, { symbols, footprints, subsystemsMd: null });
}

describe('footprint outside the symbol filters (AC-19.2)', () => {
  it('notes it, naming the filters and the symbol own footprint, without refusing', async () => {
    const v = await check('Sensor', 'DFN_1x1mm');
    expect(v.ok).toBe(true);
    expect(v.warnings).toEqual([
      'U1: footprint "Pkg:DFN_1x1mm" matches none of the footprint filters of symbol "Filt:Sensor" (Sensirion?DFN*2x2mm*); ' +
        'the symbol\'s own footprint is "Pkg:DFN_2x2mm"; confirm the package against the datasheet',
    ]);
    expect(formatManifestFindings(v)).toContain('notes:\n  - U1: footprint');
  });

  it('says nothing for a footprint a filter matches', async () => {
    expect((await check('Sensor', 'Sensirion_DFN-2_2x2mm')).warnings).toEqual([]);
  });

  it('says nothing for the symbol own footprint, even outside its filters', async () => {
    expect((await check('OffFilter', 'DFN_1x1mm')).warnings).toEqual([]);
  });

  it('matches a Lib:Name filter against the whole id, ignoring case', async () => {
    expect((await check('Qualified', 'DFN_1x1mm')).warnings).toEqual([]);
    expect((await check('Qualified', 'DFN_2x2mm')).warnings).toHaveLength(1);
  });

  it('says nothing for a symbol with no filters', async () => {
    expect((await check('Unfiltered', 'DFN_1x1mm')).warnings).toEqual([]);
  });

  it('does not offer an own footprint that is not installed', async () => {
    const [warning] = (await check('Missing', 'DFN_1x1mm')).warnings;
    expect(warning).toContain('(SOT?23*); confirm the package');
    expect(warning).not.toContain('Gone:Nowhere');
  });

  it('reads a derived symbol own filters, again after the copy is vendored', async () => {
    expect((await check('OwnFilters', 'DFN_1x1mm')).warnings).toEqual([]);
    expect((await check('OwnFilters', 'DFN_1x1mm')).warnings).toEqual([]);
    expect((await check('OwnFilters', 'DFN_2x2mm')).warnings).toHaveLength(1);
  });

  it('gives a derived symbol without filters those of its base', async () => {
    expect((await check('Inherits', 'DFN_1x1mm')).warnings[0]).toContain(
      '"Filt:Inherits" (Sensirion?DFN*2x2mm*); the symbol\'s own footprint is "Pkg:DFN_2x2mm"',
    );
  });

  // A vendored copy of a derived symbol can be its base's block, so its filters may not be the part's.
  it('says nothing when only the vendored copy of the symbol is left', async () => {
    await check('OwnFilters', 'DFN_1x1mm');
    const v = await check('OwnFilters', 'DFN_1x1mm', []);
    expect(v.ok).toBe(true);
    expect(v.warnings).toEqual([]);
  });

  it('reads the filters of a symbol from the project sym-lib-table', async () => {
    const project = path.join(root, 'project');
    await mkdir(project);
    await writeFile(path.join(project, 'sym-lib-table'), `(sym_lib_table (lib (name "Filt")(type "KiCad")(uri "${path.join(root, 'sym', 'Filt.kicad_sym')}")(options "")(descr "")))\n`);
    expect((await check('Sensor', 'DFN_1x1mm', [], project)).warnings).toHaveLength(1);
  });

  it('treats every other character of a filter literally', async () => {
    expect((await check('Dotted', 'DFN_2x2mm')).warnings).toHaveLength(1);
  });

  it('matches a many-star filter without backtracking for seconds', { timeout: 1000 }, async () => {
    expect((await check('Hostile', LONG_NAME)).warnings).toHaveLength(1);
  });
});
