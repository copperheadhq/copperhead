/**
 * Fetch datasheets through the `research` egress profile and keep the local
 * cache and the committed index in step (add-part-research-tools D6, D12).
 *
 * Networked: only the `fetch_datasheet` tool and `copperhead datasheets fetch`
 * import this, and the import-graph test keeps it out of `check`, `export`,
 * `src/kicad/` and `src/memory/`.
 */
import { DEFAULT_DATASHEET_HOSTS, researchProfile, WebEvidenceRun, type NetDeps, type NetOutcome } from './net.js';
import { redactUrl, sha256Hex } from './evidence.js';
import { extractPdfPages, looksLikePdf, pagesToCacheText } from './pdf.js';
import {
  cachePaths,
  datasheetId,
  readIndex,
  writeCacheFile,
  writeIndex,
  type DatasheetEntry,
  type DatasheetIndex,
} from './datasheet-index.js';
import type { ResearchUserConfig } from '../config.js';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface DatasheetRunOptions extends NetDeps {
  research?: ResearchUserConfig;
}

/** One `research` profile run: the allowlist from config, or the shipped default list. */
export function openResearchRun(opts: DatasheetRunOptions = {}): WebEvidenceRun {
  const { research, ...deps } = opts;
  return new WebEvidenceRun({
    ...deps,
    profile: researchProfile(research?.maxPdfMB ?? 10),
    allowHosts: research?.allowHosts?.length ? research.allowHosts : DEFAULT_DATASHEET_HOSTS,
    requestBudget: 50,
  });
}

export type FetchDatasheetResult =
  | {
      ok: true;
      entry: DatasheetEntry;
      /** Repo-relative path of the cached text the agent reads with read_file. */
      textPath: string;
      /** True when these exact bytes were already indexed. */
      unchanged: boolean;
      /** Ids of older entries for the same URL that this fetch superseded. */
      superseded: string[];
      requests: number;
    }
  | { ok: false; detail: string; entry?: DatasheetEntry; requests: number };

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function describeRefusal(o: Extract<NetOutcome, { kind: 'refused' }>): string {
  return `${o.reason}: ${o.detail}`;
}

/**
 * Fetch one datasheet, cache its PDF and per-page text, and record it in the
 * index. A PDF over the size cap is indexed with `cached: false` so a citation
 * can still name its URL. The same bytes again change nothing; new bytes for
 * a known URL add an entry and mark the older one superseded.
 */
export async function fetchDatasheet(
  repoRoot: string,
  docsDir: string,
  args: { url: string; mpn?: string },
  opts: DatasheetRunOptions & { run?: WebEvidenceRun } = {},
): Promise<FetchDatasheetResult> {
  const run = opts.run ?? openResearchRun(opts);
  const now = opts.now ?? Date.now;
  try {
    const outcome = await run.get(args.url);
    if (outcome.kind === 'refused') {
      if (outcome.reason === 'too-large') {
        const entry: DatasheetEntry = {
          id: datasheetId({ ...(args.mpn ? { mpn: args.mpn } : {}), url: args.url, hash: sha256Hex(args.url) }),
          url: redactUrl(outcome.url, 'all'),
          ...(args.mpn ? { mpn: args.mpn } : {}),
          retrievedAt: iso(now()),
          cached: false,
          note: `over the ${opts.research?.maxPdfMB ?? 10} MB cap (research.maxPdfMB)`,
        };
        const index = (await readIndex(repoRoot, docsDir)) ?? { version: 1, datasheets: [] };
        if (!index.datasheets.some((e) => e.id === entry.id)) {
          index.datasheets.push(entry);
          await writeIndex(repoRoot, docsDir, index);
        }
        return { ok: false, detail: `not cached: ${describeRefusal(outcome)}; the URL is indexed as "${entry.id}" (cached: false)`, entry, requests: run.requests };
      }
      return { ok: false, detail: `not fetched: ${describeRefusal(outcome)}`, requests: run.requests };
    }
    if (outcome.status < 200 || outcome.status >= 300) return { ok: false, detail: `not fetched: HTTP ${outcome.status}`, requests: run.requests };
    if (!looksLikePdf(outcome.body)) return { ok: false, detail: 'not fetched: the response is not a PDF', requests: run.requests };

    const pdfSha256 = sha256Hex(outcome.body);
    const index: DatasheetIndex = (await readIndex(repoRoot, docsDir)) ?? { version: 1, datasheets: [] };
    const files = cachePaths(repoRoot, pdfSha256);
    const known = index.datasheets.find((e) => e.pdfSha256 === pdfSha256);
    if (known && existsSync(files.text)) {
      return { ok: true, entry: known, textPath: path.relative(repoRoot, files.text), unchanged: true, superseded: [], requests: run.requests };
    }

    const pdf = await extractPdfPages(outcome.body);
    if (!pdf.ok) return { ok: false, detail: `not cached: ${pdf.detail}`, requests: run.requests };
    const text = pagesToCacheText(pdf.pages);
    await writeCacheFile(files.pdf, outcome.body);
    await writeCacheFile(files.text, text);
    if (known) {
      // indexed before, cache was missing (a fresh clone): refilled, index unchanged
      return { ok: true, entry: known, textPath: path.relative(repoRoot, files.text), unchanged: true, superseded: [], requests: run.requests };
    }

    const url = redactUrl(outcome.url, 'all');
    const entry: DatasheetEntry = {
      id: datasheetId({ ...(args.mpn ? { mpn: args.mpn } : {}), ...(pdf.title ? { title: pdf.title } : {}), url, hash: pdfSha256 }),
      url,
      ...(args.mpn ? { mpn: args.mpn } : {}),
      ...(pdf.title ? { title: pdf.title } : {}),
      retrievedAt: iso(outcome.retrievedAt),
      cached: true,
      pdfSha256,
      textSha256: sha256Hex(text),
      pages: pdf.pages.length,
      bytes: outcome.body.byteLength,
      extractor: pdf.extractor,
    };
    const superseded: string[] = [];
    for (const old of index.datasheets) {
      if (old.url === url && old.id !== entry.id && !old.supersededBy && old.cached) {
        old.supersededBy = entry.id;
        superseded.push(old.id);
      }
    }
    index.datasheets.push(entry);
    await writeIndex(repoRoot, docsDir, index);
    return { ok: true, entry, textPath: path.relative(repoRoot, files.text), unchanged: false, superseded, requests: run.requests };
  } finally {
    if (!opts.run) run.close();
  }
}

export interface RefetchLine {
  id: string;
  result: 'cached' | 'already-cached' | 'changed' | 'skipped' | 'failed';
  detail: string;
}

/**
 * `copperhead datasheets fetch [ids…]`: refill the local cache from the index.
 * A file whose bytes no longer match its indexed hash is not cached under the
 * old entry: its citations stay "not checkable" until a person re-fetches and
 * revisits them.
 */
export async function refetchDatasheets(
  repoRoot: string,
  docsDir: string,
  ids: readonly string[],
  opts: DatasheetRunOptions = {},
): Promise<RefetchLine[]> {
  const index = await readIndex(repoRoot, docsDir);
  // no index: nothing to refill, but a named id is still unknown, not silently fine
  if (!index) return ids.map((id) => ({ id, result: 'failed' as const, detail: 'no such id in the index' }));
  const wanted = ids.length ? index.datasheets.filter((e) => ids.includes(e.id)) : index.datasheets;
  const out: RefetchLine[] = ids.filter((id) => !index.datasheets.some((e) => e.id === id)).map((id) => ({ id, result: 'failed', detail: 'no such id in the index' }));
  const run = openResearchRun(opts);
  try {
    for (const e of wanted) {
      if (!e.cached || !e.pdfSha256) {
        out.push({ id: e.id, result: 'skipped', detail: e.note ?? 'never cached' });
        continue;
      }
      const files = cachePaths(repoRoot, e.pdfSha256);
      if (existsSync(files.pdf) && existsSync(files.text)) {
        out.push({ id: e.id, result: 'already-cached', detail: 'in the local cache' });
        continue;
      }
      const got = await run.get(e.url);
      if (got.kind === 'refused') {
        out.push({ id: e.id, result: 'failed', detail: describeRefusal(got) });
        continue;
      }
      if (got.status < 200 || got.status >= 300) {
        out.push({ id: e.id, result: 'failed', detail: `HTTP ${got.status}` });
        continue;
      }
      if (sha256Hex(got.body) !== e.pdfSha256) {
        out.push({ id: e.id, result: 'changed', detail: 'the URL now serves different bytes; not cached (fetch it again with fetch_datasheet and revisit its citations)' });
        continue;
      }
      const pdf = await extractPdfPages(got.body);
      if (!pdf.ok) {
        out.push({ id: e.id, result: 'failed', detail: pdf.detail });
        continue;
      }
      const text = pagesToCacheText(pdf.pages);
      if (e.textSha256 && sha256Hex(text) !== e.textSha256) {
        out.push({ id: e.id, result: 'failed', detail: `the text extracted now differs from the indexed text (extractor ${e.extractor?.name ?? '?'} v${e.extractor?.version ?? '?'})` });
        continue;
      }
      await writeCacheFile(files.pdf, got.body);
      await writeCacheFile(files.text, text);
      out.push({ id: e.id, result: 'cached', detail: `${e.pages ?? pdf.pages.length} pages` });
    }
  } finally {
    run.close();
  }
  return out;
}
