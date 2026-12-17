/**
 * The committed datasheet index, `docs/datasheets.json`, and the local cache
 * beside it (add-part-research-tools D6). Offline: `check` reads both, and
 * only `fetch_datasheet` and `copperhead datasheets fetch` (through net.ts)
 * write them.
 *
 * The index is committed; the cache is not. `.copperhead/datasheets/` holds
 * `<pdf sha256>.pdf` and `<pdf sha256>.pdf.txt` and is gitignored, because
 * vendor terms often restrict redistributing a datasheet.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertNoSecret } from '../util/redact.js';
import type { ExtractorId } from './web/extract.js';
import { sha256Hex } from './evidence.js';

export const DATASHEET_CACHE_DIR = path.join('.copperhead', 'datasheets');
export const DATASHEET_INDEX_FILE = 'datasheets.json';

export interface DatasheetEntry {
  id: string;
  url: string;
  mpn?: string;
  title?: string;
  /** RFC 3339 UTC. */
  retrievedAt: string;
  /** False when the PDF was over the size cap: the URL stays traceable, nothing is cached. */
  cached: boolean;
  pdfSha256?: string;
  textSha256?: string;
  pages?: number;
  bytes?: number;
  extractor?: ExtractorId;
  /** Set when a later fetch of the same URL returned different bytes. */
  supersededBy?: string;
  /** Why the file is not cached. */
  note?: string;
}

export interface DatasheetIndex {
  version: 1;
  datasheets: DatasheetEntry[];
}

export function indexPath(repoRoot: string, docsDir: string): string {
  return path.join(repoRoot, docsDir, DATASHEET_INDEX_FILE);
}

export function cachePaths(repoRoot: string, pdfSha256: string): { pdf: string; text: string } {
  const base = path.join(repoRoot, DATASHEET_CACHE_DIR, pdfSha256);
  return { pdf: `${base}.pdf`, text: `${base}.pdf.txt` };
}

/** A filesystem- and reader-safe slug: lower case letters, digits and dashes. */
function slug(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** `<mpn, title or file name slug>-<first 8 hex of the hash>`. */
export function datasheetId(opts: { mpn?: string; title?: string; url: string; hash: string }): string {
  const fromUrl = (() => {
    try {
      return decodeURIComponent(new URL(opts.url).pathname.split('/').pop() ?? '').replace(/\.pdf$/i, '');
    } catch {
      return '';
    }
  })();
  const base = slug(opts.mpn ?? '') || slug(opts.title ?? '') || slug(fromUrl) || 'datasheet';
  return `${base}-${opts.hash.slice(0, 8)}`;
}

export async function readIndex(repoRoot: string, docsDir: string): Promise<DatasheetIndex | null> {
  const p = indexPath(repoRoot, docsDir);
  if (!existsSync(p)) return null;
  const raw = JSON.parse(await readFile(p, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as DatasheetIndex).datasheets)) {
    throw new Error(`${path.join(docsDir, DATASHEET_INDEX_FILE)} is not a datasheet index (expected {"version": 1, "datasheets": [...]})`);
  }
  return raw as DatasheetIndex;
}

const KEY_ORDER: (keyof DatasheetEntry)[] = [
  'id', 'url', 'mpn', 'title', 'retrievedAt', 'cached', 'pdfSha256', 'textSha256', 'pages', 'bytes', 'extractor', 'supersededBy', 'note',
];

/** Pretty-printed, fixed key order, entries by id: a re-fetch is a small, readable diff. */
export function serializeIndex(index: DatasheetIndex): string {
  const entries = [...index.datasheets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ordered = entries.map((e) => {
    const out: Record<string, unknown> = {};
    for (const k of KEY_ORDER) if (e[k] !== undefined) out[k] = k === 'extractor' && e.extractor ? { name: e.extractor.name, version: e.extractor.version } : e[k];
    return out;
  });
  return JSON.stringify({ version: 1, datasheets: ordered }, null, 2) + '\n';
}

/** Write the index atomically; refused (nothing written) when it would hold a secret. */
export async function writeIndex(repoRoot: string, docsDir: string, index: DatasheetIndex): Promise<void> {
  const p = indexPath(repoRoot, docsDir);
  const text = serializeIndex(index);
  assertNoSecret(text, path.join(docsDir, DATASHEET_INDEX_FILE));
  await mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, p);
}

/** Write a cache file unless the same content is already there. */
export async function writeCacheFile(file: string, data: Uint8Array | string): Promise<void> {
  if (existsSync(file)) return;
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}

/** The cached text of an entry, or why it cannot be read. */
export async function readCachedText(
  repoRoot: string,
  entry: DatasheetEntry,
): Promise<{ ok: true; text: string } | { ok: false; why: 'not-cached' | 'missing' | 'hash-mismatch' }> {
  if (!entry.cached || !entry.pdfSha256) return { ok: false, why: 'not-cached' };
  const file = cachePaths(repoRoot, entry.pdfSha256).text;
  if (!existsSync(file)) return { ok: false, why: 'missing' };
  const text = await readFile(file, 'utf8');
  if (entry.textSha256 && sha256Hex(text) !== entry.textSha256) return { ok: false, why: 'hash-mismatch' };
  return { ok: true, text };
}
