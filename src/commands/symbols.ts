import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile, lstat, realpath, stat as fsStat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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

const EMPTY_TABLE = '(sym_lib_table\n  (version 7)\n)\n';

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

/** Read `sym-lib-table`, distinguishing "absent" (null) from "present but not a regular file". */
async function readTable(file: string): Promise<{ text: string; mode: number } | null> {
  const st = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (!st) return null;
  if (!st.isFile()) throw new Error('Expected a regular sym-lib-table file.');
  return { text: await readFile(file, 'utf8'), mode: st.mode };
}

const registered = (text: string, prefix: string): boolean =>
  symLibTableRows(text).some((row) => row.name.startsWith(prefix));

/**
 * A cross-process lock around the table read-modify-write. Two concurrent
 * `symbols fetch` runs for different IDs would otherwise read the same table,
 * both pass the duplicate check, and the second rename would drop the first
 * run's row. The lock file lives in the OS temp directory keyed by the project
 * folder, so it never dirties the repo, and a lock left by a crashed process
 * is reclaimed after two minutes.
 */
function lockPath(dir: string): string {
  const key = createHash('sha256').update(dir).digest('hex').slice(0, 20);
  return path.join(tmpdir(), `copperhead-symbols-${key}.lock`);
}

async function acquireLock(dir: string): Promise<() => Promise<void>> {
  const file = lockPath(dir);
  const started = Date.now();
  for (;;) {
    try {
      const handle = await open(file, 'wx');
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return async () => {
        await rm(file, { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const st = await fsStat(file).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 120_000) {
        await rm(file, { force: true });
        continue;
      }
      if (Date.now() - started > 30_000) {
        throw new Error('Timed out waiting for another symbol import to finish. Retry.');
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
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
  const prefix = `EasyEDA_${id}_`;

  // Fail fast before any network work; the check is repeated under the lock.
  const initial = await readTable(table);
  if (initial && registered(initial.text, prefix)) {
    throw new Error(`${id} already registered in sym-lib-table`);
  }

  const lib = prefix + new Date().toISOString().slice(0, 10);
  const filename = lib + '.kicad_sym';
  const scratch = await mkdtemp(path.join(tmpdir(), 'copperhead-symbol-'));
  let release: (() => Promise<void>) | null = null;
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

    // The converter is slow; only the table update needs the lock, and the
    // table is re-read under it so a row another import added meanwhile is
    // kept and a duplicate is refused.
    release = await acquireLock(dir);
    const current = await readTable(table);
    if (current && registered(current.text, prefix)) {
      throw new Error(`${id} already registered in sym-lib-table`);
    }
    const original = current?.text ?? EMPTY_TABLE;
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
      await writeFile(next, updated, { mode: current?.mode });
      await writeFile(dest, text, { flag: 'wx' });
      try {
        if (current) await rename(next, table);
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
    if (release) await release();
    await rm(scratch, { recursive: true, force: true });
  }
}
