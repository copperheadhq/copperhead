import { mkdir, mkdtemp, readFile, rename, rm, writeFile, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import { resolveInRepo } from '../util/paths.js';
import { symLibTableRows } from '../kicad/draft/draft.js';
import { children, isList, parseSexp, property } from '../kicad/sexp.js';
import { pinsOfSymbolNode } from '../kicad/symlib.js';

export interface FetchedSymbol {
  libId: string;
  name: string;
  mpn: string | null;
  lcsc: string | null;
}

/** Compare MPNs the way a person reads them: trimmed, upper-cased, spaces removed. */
const normMpn = (value: string): string => value.trim().toUpperCase().replace(/\s+/g, '');

async function convert(id: string, file: string): Promise<void> {
  try {
    await execa('easyeda2kicad', ['--symbol', '--lcsc_id', id, '--output', file], {
      cwd: path.dirname(file), timeout: 60000, stdin: 'ignore',
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Install easyeda2kicad on PATH to fetch symbols.');
    throw err;
  }
}

export async function fetchSymbol(
  root: string,
  anchor: string | null,
  rawId: string,
  run = convert,
  expectedMpn?: string,
): Promise<FetchedSymbol> {
  const id = rawId.toUpperCase();
  if (!/^C[1-9]\d*$/.test(id)) throw new Error('Expected an LCSC ID such as C180352.');
  const dir = await realpath(resolveInRepo(root, path.dirname(anchor ?? '.')));
  resolveInRepo(await realpath(root), dir);
  const table = path.join(dir, 'sym-lib-table');
  const stat = await lstat(table).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (stat && !stat.isFile()) throw new Error('Expected a regular sym-lib-table file.');
  const original = stat ? await readFile(table, 'utf8') : '(sym_lib_table\n  (version 7)\n)\n';
  const prefix = `EasyEDA_${id}_`;
  if (symLibTableRows(original).some(row => row.name.startsWith(prefix))) {
    throw new Error(`${id} already registered in sym-lib-table`);
  }
  const lib = prefix + new Date().toISOString().slice(0, 10);
  const filename = lib + '.kicad_sym';
  const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-symbol-'));
  try {
    const file = path.join(scratch, filename);
    await run(id, file);
    const text = await readFile(file, 'utf8');
    const nodes = parseSexp(text);
    const first = nodes[0];
    const symbols = nodes.length === 1 && first && isList(first) && first[0] === 'kicad_symbol_lib'
      ? children(first, 'symbol') : [];
    const symbol = symbols[0];
    const name = symbol?.[1];
    if (symbols.length !== 1 || !symbol || typeof name !== 'string' || !name || /[:|\r\n]/.test(name) || !pinsOfSymbolNode(symbol).length) {
      throw new Error('Expected one named KiCad symbol with pins. Check the LCSC ID.');
    }
    const mpn = property(symbol, 'MPN') ?? null;
    const lcsc = property(symbol, 'LCSC Part') ?? null;
    if (expectedMpn) {
      const want = normMpn(expectedMpn);
      const seen = [name, mpn].filter((v): v is string => typeof v === 'string' && v !== '').map(normMpn);
      if (!seen.includes(want)) {
        throw new Error(
          `Fetched ${name}${mpn ? ` (MPN ${mpn})` : ''} for ${id}, which does not match the expected MPN ${expectedMpn}. Check the LCSC ID.`,
        );
      }
    }
    const libs = path.join(dir, 'easyeda-symbols');
    await mkdir(libs, { recursive: true });
    if (!(await lstat(libs)).isDirectory()) throw new Error('Expected a local easyeda-symbols directory.');
    const dest = path.join(libs, filename);
    const row = `  (lib (name "${lib}")(type "KiCad")(uri "\${KIPRJMOD}/easyeda-symbols/${filename}")(options "")(descr "EasyEDA/LCSC ${id}"))\n`;
    const end = original.lastIndexOf(')');
    const updated = original.slice(0, end) + '\n' + row + original.slice(end);
    const staging = await mkdtemp(path.join(dir, '.symbol-import-'));
    try {
      const next = path.join(staging, 'sym-lib-table');
      await writeFile(next, updated, { mode: stat?.mode });
      await writeFile(dest, text, { flag: 'wx' });
      try {
        if (stat && await readFile(table, 'utf8') !== original) throw new Error('sym-lib-table changed during fetch. Retry.');
        if (stat) await rename(next, table);
        else await writeFile(table, updated, { flag: 'wx' });
      } catch (error) {
        await rm(dest);
        throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { libId: `${lib}:${name}`, name, mpn, lcsc };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
