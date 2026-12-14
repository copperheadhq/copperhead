import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fetchSymbol } from '../src/commands/symbols.js';
import { SymbolSource } from '../src/kicad/draft/symsource.js';
import { projectSymbolDirs, resolveLibrarySymbol, searchInstalledSymbols, verifySchematicSymbols } from '../src/kicad/symlib.js';

let root: string;
let table: string;
const fixture = `(kicad_symbol_lib (version 20211014) (generator test)
  (symbol "TLV3691IDCKR"
    (property "MPN" "TLV3691IDCKR" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (property "LCSC Part" "C180352" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (symbol "TLV3691IDCKR_1_1"
      (pin input line (at 0 0 0) (length 2.54) (name "IN+") (number "1")))))`;
const convert = async (_id: string, file: string) => writeFile(file, fixture);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'fetch-test-'));
  await mkdir(path.join(root, 'pcb'));
  table = path.join(root, 'pcb', 'sym-lib-table');
  vi.stubEnv('KICAD_SYMBOL_DIR', root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('makes the same dated library available to search, pin lookup and drafting', async () => {
  const schematic = 'pcb/main.kicad_sch';
  const { libId: id } = await fetchSymbol(root, schematic, 'c180352', convert);
  expect(id).toMatch(/^EasyEDA_C180352_\d{4}-\d\d-\d\d:TLV3691IDCKR$/);
  const dirs = await projectSymbolDirs(root, { schematic, board: null });
  expect(dirs).toContain(root);
  expect(await searchInstalledSymbols('TLV3691', dirs)).toContain(id);
  expect(await resolveLibrarySymbol(id, dirs)).toMatchObject({ status: 'ok', pins: [{ number: '1' }] });
  const source = new SymbolSource(root, [], false, path.dirname(table));
  expect((await source.resolve(id)).pins).toHaveLength(1);
});

it('checks a schematic against imported pins instead of skipping the library', async () => {
  const { libId: id } = await fetchSymbol(root, 'pcb/x', 'C1', convert);
  const sch = path.join(root, 'pcb', 'x.kicad_sch');
  await writeFile(sch, `(kicad_sch (lib_symbols (symbol "${id}" (pin input line (name "IN+") (number "2")))))`);
  const result = await verifySchematicSymbols(sch);
  expect(result.checked).toBe(1);
  expect(result.skipped).toBe(0);
  expect(result.findings).toMatchObject([{ kind: 'pin-mismatch', detail: expect.stringContaining('pin numbers differ') }]);
});

it('keeps custom rows and rejects a duplicate without rewriting the table', async () => {
  const row = '(lib (name "Mine")(type "KiCad")(uri "mine.kicad_sym"))';
  await writeFile(table, `(sym_lib_table\n  ${row}\n)\n`);
  await fetchSymbol(root, 'pcb/x', 'C1', convert);
  const before = await readFile(table, 'utf8');
  expect(before).toContain(row);
  await expect(fetchSymbol(root, 'pcb/x', 'C1', convert)).rejects.toThrow('already registered');
  expect(await readFile(table, 'utf8')).toBe(before);
});

it('refuses invalid input and malformed tables before invoking the converter', async () => {
  const run = vi.fn(convert);
  await expect(fetchSymbol(root, null, '../C1', run)).rejects.toThrow('LCSC ID');
  await expect(fetchSymbol(root, '../x', 'C1', run)).rejects.toThrow('escapes');
  await writeFile(table, '(sym_lib_table');
  await expect(fetchSymbol(root, 'pcb/x', 'C1', run)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});

it('reports the imported MPN and LCSC properties', async () => {
  const result = await fetchSymbol(root, 'pcb/x', 'C180352', convert);
  expect(result).toMatchObject({ name: 'TLV3691IDCKR', mpn: 'TLV3691IDCKR', lcsc: 'C180352' });
});

it('accepts a matching expected MPN and refuses a different part', async () => {
  const ok = await fetchSymbol(root, 'pcb/x', 'C180352', convert, 'TLV3691IDCKR');
  expect(ok.libId).toMatch(/:TLV3691IDCKR$/);
  const before = await readFile(table, 'utf8');
  await expect(fetchSymbol(root, 'pcb/y', 'C999999', convert, 'TLV3692IDCKR')).rejects.toThrow(
    'does not match the expected MPN TLV3692IDCKR',
  );
  expect(await readFile(table, 'utf8')).toBe(before);
});

it('verifies a split-folder project through the same symbol anchor import used', async () => {
  const config = { board: 'pcb/board.kicad_pcb', schematic: 'sch/main.kicad_sch' };
  await mkdir(path.join(root, 'sch'));
  const { libId } = await fetchSymbol(root, config.schematic, 'C180352', convert);
  const sch = path.join(root, 'sch', 'main.kicad_sch');
  await writeFile(sch, `(kicad_sch (lib_symbols (symbol "${libId}" (pin input line (name "IN+") (number "2")))))`);
  const anchored = await verifySchematicSymbols(sch, process.env, { root, config });
  expect(anchored.checked).toBe(1);
  expect(anchored.findings).toMatchObject([{ kind: 'pin-mismatch' }]);
  // The unanchored fallback (the schematic's own folder) agrees: the import
  // lives beside the schematic, so no path reports it as not installed.
  const unanchored = await verifySchematicSymbols(sch);
  expect(unanchored.checked).toBe(1);
});

it('drafting resolves an imported symbol in a split-folder project', async () => {
  const config = { board: 'pcb/board.kicad_pcb', schematic: 'sch/main.kicad_sch' };
  await mkdir(path.join(root, 'sch'));
  const { libId } = await fetchSymbol(root, config.schematic, 'C180352', convert);
  // Same resolution path the drafting engine uses: project library first.
  const source = new SymbolSource(root, undefined, false, path.join(root, 'sch'));
  expect((await source.resolve(libId)).pins).toHaveLength(1);
});

it('concurrent imports keep every row', async () => {
  await Promise.all([
    fetchSymbol(root, 'pcb/x', 'C1', convert),
    fetchSymbol(root, 'pcb/x', 'C2', convert),
  ]);
  const text = await readFile(table, 'utf8');
  expect(text).toContain('(name "EasyEDA_C1_');
  expect(text).toContain('(name "EasyEDA_C2_');
});

it('leaves the project untouched for a pinless symbol', async () => {
  await expect(fetchSymbol(root, 'pcb/x', 'C1', async (_, file) =>
    writeFile(file, '(kicad_symbol_lib (symbol "Empty"))'))).rejects.toThrow('with pins');
  await expect(readFile(table)).rejects.toMatchObject({ code: 'ENOENT' });
});
