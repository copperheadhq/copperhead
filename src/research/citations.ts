/**
 * Datasheet citations and their offline check (add-part-research-tools D8).
 *
 * A citation is `{datasheet, page, quote}`: an id in `docs/datasheets.json`, a
 * 1-based page and a verbatim quote of at most 300 characters. It can sit on
 * any constraint in `.copperhead/constraints.json` (as `citation`, beside its
 * free-text `source`) and in `docs/parts.citations.json` for manifest specs.
 *
 * `check` proves each quote is on its page of the cached text, without
 * network. A citation whose datasheet is not in the local cache (a fresh
 * clone, CI) is "not checkable": counted and listed, never an error, because
 * the PDFs are not committed and `copperhead datasheets fetch` refills them.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { cacheTextToPages } from './pdf.js';
import { readCachedText, readIndex, DATASHEET_INDEX_FILE, type DatasheetEntry } from './datasheet-index.js';
import { normalizeQuoteText } from './web/extract.js';

export const MAX_CITATION_QUOTE = 300;
export const PARTS_CITATIONS_FILE = 'parts.citations.json';

export interface Citation {
  datasheet: string;
  page: number;
  quote: string;
}

/** Where a citation was found, for messages: a file and a key inside it. */
export interface CitationSite {
  file: string;
  key: string;
  citation: unknown;
}

export type CitationState =
  | 'valid'
  | 'not-checkable'
  | 'superseded'
  | 'invalid'
  | 'dangling'
  | 'hash-mismatch'
  | 'no-such-page'
  | 'quote-not-on-page';

export interface CitationFinding {
  file: string;
  key: string;
  datasheet: string | null;
  page: number | null;
  state: CitationState;
  /** error fails `check`; warning and info do not. */
  severity: 'error' | 'warning' | 'info';
  detail: string;
}

export interface CitationReport {
  ok: boolean;
  checked: number;
  valid: number;
  notCheckable: number;
  findings: CitationFinding[];
}

/** The shape check; null when well formed, else why not. */
export function citationProblem(c: unknown): string | null {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'a citation is an object {datasheet, page, quote}';
  const o = c as Record<string, unknown>;
  if (typeof o.datasheet !== 'string' || !o.datasheet.trim()) return '`datasheet` must name an id in docs/datasheets.json';
  if (!Number.isInteger(o.page) || (o.page as number) < 1) return '`page` must be a whole number, 1 or more';
  if (typeof o.quote !== 'string' || !normalizeQuoteText(o.quote)) return '`quote` must be the datasheet\'s own words';
  if (normalizeQuoteText(o.quote).length > MAX_CITATION_QUOTE) return `\`quote\` is longer than ${MAX_CITATION_QUOTE} characters`;
  return null;
}

/** Quote and page text compared the same way: the shared quote normalization, then case folded. */
function comparable(s: string): string {
  return normalizeQuoteText(s).toLowerCase();
}

/** Check one citation against the index and the local cache. */
export async function checkCitation(
  repoRoot: string,
  site: CitationSite,
  byId: ReadonlyMap<string, DatasheetEntry>,
  textCache: Map<string, Awaited<ReturnType<typeof readCachedText>>>,
): Promise<CitationFinding> {
  const base = { file: site.file, key: site.key };
  const problem = citationProblem(site.citation);
  if (problem) return { ...base, datasheet: null, page: null, state: 'invalid', severity: 'error', detail: problem };
  const c = site.citation as Citation;
  const at = { ...base, datasheet: c.datasheet, page: c.page };
  const entry = byId.get(c.datasheet);
  if (!entry) return { ...at, state: 'dangling', severity: 'error', detail: `no datasheet "${c.datasheet}" in ${DATASHEET_INDEX_FILE}` };
  let read = textCache.get(entry.id);
  if (!read) {
    read = await readCachedText(repoRoot, entry);
    textCache.set(entry.id, read);
  }
  if (!read.ok) {
    if (read.why === 'hash-mismatch') {
      return { ...at, state: 'hash-mismatch', severity: 'error', detail: `the cached text of "${entry.id}" does not match its hash in ${DATASHEET_INDEX_FILE}` };
    }
    const why = read.why === 'not-cached' ? `"${entry.id}" was never cached${entry.note ? ` (${entry.note})` : ''}` : `"${entry.id}" is not in the local cache (copperhead datasheets fetch ${entry.id})`;
    return { ...at, state: 'not-checkable', severity: 'info', detail: why };
  }
  const pages = cacheTextToPages(read.text);
  if (c.page > pages.length) {
    return { ...at, state: 'no-such-page', severity: 'error', detail: `"${entry.id}" has ${pages.length} page${pages.length === 1 ? '' : 's'}, not ${c.page}` };
  }
  const quote = comparable(c.quote);
  if (!comparable(pages[c.page - 1]!).includes(quote)) {
    const elsewhere = pages.findIndex((p) => comparable(p).includes(quote));
    return {
      ...at,
      state: 'quote-not-on-page',
      severity: 'error',
      detail: `the quote is not on page ${c.page} of "${entry.id}"${elsewhere >= 0 ? ` (it is on page ${elsewhere + 1})` : ''}`,
    };
  }
  if (entry.supersededBy) {
    return { ...at, state: 'superseded', severity: 'warning', detail: `"${entry.id}" was replaced by "${entry.supersededBy}" (the same URL now serves different bytes); revisit this citation` };
  }
  return { ...at, state: 'valid', severity: 'info', detail: 'quote found' };
}

/** Every citation in the repo: constraint `citation` fields and `docs/parts.citations.json`. */
export async function collectCitations(repoRoot: string, docsDir: string): Promise<CitationSite[]> {
  const sites: CitationSite[] = [];
  const constraintsFile = path.join('.copperhead', 'constraints.json');
  const cPath = path.join(repoRoot, constraintsFile);
  if (existsSync(cPath)) {
    try {
      const reg = JSON.parse(await readFile(cPath, 'utf8')) as Record<string, Record<string, unknown>>;
      for (const [key, c] of Object.entries(reg)) {
        if (c && typeof c === 'object' && 'citation' in c) sites.push({ file: constraintsFile, key, citation: c.citation });
      }
    } catch {
      // an unreadable registry is reported by the constraint checks, not here
    }
  }
  const pcRel = path.join(docsDir, PARTS_CITATIONS_FILE);
  const pcPath = path.join(repoRoot, pcRel);
  if (existsSync(pcPath)) {
    let doc: unknown;
    try {
      doc = JSON.parse(await readFile(pcPath, 'utf8'));
    } catch (err) {
      sites.push({ file: pcRel, key: '(file)', citation: `not JSON: ${(err as Error).message}` });
      return sites;
    }
    const list = (doc as { citations?: unknown }).citations;
    if (!Array.isArray(list)) {
      sites.push({ file: pcRel, key: '(file)', citation: 'expected {"citations": [...]}' });
    } else {
      list.forEach((item, i) => {
        const o = (item ?? {}) as Record<string, unknown>;
        const key = typeof o.component === 'string' && typeof o.field === 'string' ? `${o.component}.${o.field}` : `citations[${i}]`;
        sites.push({ file: pcRel, key, citation: { datasheet: o.datasheet, page: o.page, quote: o.quote } });
      });
    }
  }
  return sites;
}

/**
 * Check every citation offline. With no citations and no index this is a
 * no-op (`checked: 0`), so repos that never use research see nothing new.
 */
export async function checkCitations(repoRoot: string, docsDir: string): Promise<CitationReport> {
  const sites = await collectCitations(repoRoot, docsDir);
  const report: CitationReport = { ok: true, checked: 0, valid: 0, notCheckable: 0, findings: [] };
  if (!sites.length) return report;
  let index;
  try {
    index = await readIndex(repoRoot, docsDir);
  } catch (err) {
    report.ok = false;
    report.findings.push({ file: path.join(docsDir, DATASHEET_INDEX_FILE), key: '(file)', datasheet: null, page: null, state: 'invalid', severity: 'error', detail: (err as Error).message });
    return report;
  }
  const byId = new Map((index?.datasheets ?? []).map((e) => [e.id, e] as const));
  const cache = new Map<string, Awaited<ReturnType<typeof readCachedText>>>();
  for (const site of sites) {
    const f = await checkCitation(repoRoot, site, byId, cache);
    report.checked++;
    if (f.state === 'valid') report.valid++;
    else {
      if (f.state === 'not-checkable') report.notCheckable++;
      if (f.state === 'superseded') report.valid++;
      report.findings.push(f);
    }
    if (f.severity === 'error') report.ok = false;
  }
  return report;
}

/** One line per finding, then a summary line, for `check`'s log. */
export function formatCitations(r: CitationReport): string[] {
  if (!r.checked) return [];
  const lines: string[] = [];
  for (const f of r.findings) {
    if (f.state === 'not-checkable') continue;
    const where = `${f.file} ${f.key}${f.datasheet ? ` → ${f.datasheet}${f.page ? ` p.${f.page}` : ''}` : ''}`;
    lines.push(`citation ${f.severity === 'error' ? '✗' : '!'} ${where}: ${f.detail}`);
  }
  const head = r.ok ? 'citations ✓' : 'citations ✗';
  lines.push(`${head} ${r.valid} of ${r.checked} proven${r.notCheckable ? `, ${r.notCheckable} not checkable (datasheet not in the local cache; run copperhead datasheets fetch)` : ''}`);
  return lines;
}
