/**
 * add-part-research-tools, first slice: the `research` egress profile, the
 * datasheet cache and committed index, citations and their offline check,
 * the `fetch_datasheet` gate and `copperhead datasheets fetch`
 * (design D2, D6, D7, D8, D11, D12; part-research delta spec).
 *
 * The network is a fake transport: every guard in net.ts runs on the real
 * https URL, and DNS answers a public documentation-free address.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostMatches, researchProfile, WebEvidenceRun, DEFAULT_DATASHEET_HOSTS } from '../src/research/net.js';
import { fetchDatasheet, refetchDatasheets, type DatasheetRunOptions } from '../src/research/datasheets.js';
import { cachePaths, readIndex, serializeIndex, datasheetId } from '../src/research/datasheet-index.js';
import { checkCitations, citationProblem } from '../src/research/citations.js';
import { extractPdfPages, pagesToCacheText, cacheTextToPages } from '../src/research/pdf.js';
import { sanitizeResearchConfig, loadConfig } from '../src/config.js';
import { runCheck } from '../src/commands/check.js';
import { availableTools, dispatchToolResult, type RunContext } from '../src/agent/tools.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import { Transcript } from '../src/agent/transcript.js';
import { GIT_ADD_EXCLUDES } from '../src/util/git.js';
import { makePdf } from './helpers/pdf.js';

const DS_URL = 'https://www.ti.com/lit/ds/tps63020.pdf';
const PAGES = [
  ['TPS63020 High Efficiency Buck-Boost Converter', 'Input voltage range: 1.8 V to 5.5 V'],
  ['Absolute Maximum Ratings', 'Output current: 4 A switch current limit'],
];

interface Served {
  status?: number;
  type?: string;
  body?: Uint8Array | string;
  location?: string;
  length?: number;
}

/** A fake transport keyed by URL; robots.txt is 404 (no rules) unless served. */
function fakeNet(routes: Record<string, Served>) {
  const calls: string[] = [];
  const deps: DatasheetRunOptions = {
    transport: async (url) => {
      calls.push(url);
      const r = routes[url] ?? (url.endsWith('/robots.txt') ? { status: 404 } : { status: 404 });
      const headers: Record<string, string> = {};
      if (r.type) headers['content-type'] = r.type;
      if (r.location) headers.location = r.location;
      if (r.length !== undefined) headers['content-length'] = String(r.length);
      const body = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
      return new Response(body ?? null, { status: r.status ?? 200, headers });
    },
    resolve: async () => ['93.184.216.34'],
    now: () => Date.UTC(2026, 11, 17, 12, 0, 0),
    sleep: async () => {},
    rng: () => 0,
    secrets: () => [],
  };
  return { deps, calls };
}

let repo: string;
beforeEach(async () => {
  repo = mkdtempSync(path.join(tmpdir(), 'ch-ds-'));
  await mkdir(path.join(repo, 'docs'), { recursive: true });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('the research profile (D11)', () => {
  it('reads only allowlisted hosts, subdomains at a label boundary', () => {
    expect(DEFAULT_DATASHEET_HOSTS.some((p) => hostMatches(p, 'www.ti.com'))).toBe(true);
    expect(DEFAULT_DATASHEET_HOSTS.some((p) => hostMatches(p, 'ti.com'))).toBe(false);
    expect(DEFAULT_DATASHEET_HOSTS.some((p) => hostMatches(p, 'notti.com'))).toBe(false);
  });

  it('refuses a host off the allowlist before any request', async () => {
    const { deps, calls } = fakeNet({});
    const res = await fetchDatasheet(repo, 'docs/', { url: 'https://evil.example.net/ds.pdf' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/research\.allowHosts/);
    expect(calls).toEqual([]);
  });

  it('refuses a redirect to a host off the allowlist', async () => {
    const { deps } = fakeNet({ [DS_URL]: { status: 302, location: 'https://evil.example.net/x.pdf' } });
    const res = await fetchDatasheet(repo, 'docs/', { url: DS_URL }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/redirect refused/);
  });

  it('refuses an HTML page: datasheets are PDFs', async () => {
    const { deps } = fakeNet({ [DS_URL]: { type: 'text/html', body: '<p>hi</p>' } });
    const res = await fetchDatasheet(repo, 'docs/', { url: DS_URL }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/research profile/);
  });

  it('refuses a body that is not a PDF whatever its content type says', async () => {
    const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: 'not a pdf at all' } });
    const res = await fetchDatasheet(repo, 'docs/', { url: DS_URL }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/not a PDF/);
  });

  it('caps the body at maxPdfMB', () => {
    expect(researchProfile(1).maxBytes).toBe(1024 * 1024);
    expect(researchProfile(1000).maxBytes).toBe(32 * 1024 * 1024);
  });
});

describe('fetch_datasheet: local cache, committed index (D6)', () => {
  it('caches the PDF and its page text and indexes it', async () => {
    const pdf = makePdf(PAGES, 'TPS63020 datasheet');
    const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: pdf } });
    const res = await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.entry.id).toMatch(/^tps63020-[0-9a-f]{8}$/);
    expect(res.entry).toMatchObject({ url: DS_URL, mpn: 'TPS63020', title: 'TPS63020 datasheet', cached: true, pages: 2, extractor: { name: 'pdf-text', version: 1 } });
    expect(res.entry.retrievedAt).toBe('2026-12-17T12:00:00Z');
    const files = cachePaths(repo, res.entry.pdfSha256!);
    expect(existsSync(files.pdf)).toBe(true);
    const text = await readFile(files.text, 'utf8');
    expect(text).toContain('[page 2]');
    expect(cacheTextToPages(text)[1]).toContain('Output current: 4 A switch current limit');
    expect(res.textPath).toBe(path.join('.copperhead', 'datasheets', `${res.entry.pdfSha256}.pdf.txt`));
    const index = await readIndex(repo, 'docs/');
    expect(index!.datasheets).toHaveLength(1);
  });

  it('the same bytes again change nothing', async () => {
    const pdf = makePdf(PAGES);
    const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: pdf } });
    await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, deps);
    const before = await readFile(path.join(repo, 'docs', 'datasheets.json'), 'utf8');
    const again = await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, deps);
    expect(again.ok && again.unchanged).toBe(true);
    expect(await readFile(path.join(repo, 'docs', 'datasheets.json'), 'utf8')).toBe(before);
  });

  it('new bytes for a known URL add an entry and supersede the old one', async () => {
    const first = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf(PAGES) } });
    const a = await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, first.deps);
    const second = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf([...PAGES, ['Revision B']]) } });
    const b = await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, second.deps);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.superseded).toEqual([a.entry.id]);
    const index = await readIndex(repo, 'docs/');
    expect(index!.datasheets.find((e) => e.id === a.entry.id)!.supersededBy).toBe(b.entry.id);
  });

  it('an oversized PDF is indexed with cached: false and nothing is stored', async () => {
    const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf(PAGES), length: 50 * 1024 * 1024 } });
    const res = await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, { ...deps, research: { enabled: true, maxPdfMB: 1 } });
    expect(res.ok).toBe(false);
    expect(res.entry?.cached).toBe(false);
    const index = await readIndex(repo, 'docs/');
    expect(index!.datasheets[0]).toMatchObject({ url: DS_URL, cached: false });
    expect(existsSync(path.join(repo, '.copperhead', 'datasheets'))).toBe(false);
  });

  it('refuses to write an index that would hold a credential', async () => {
    const secretUrl = 'https://www.ti.com/lit/ds/tps63020.pdf?sig=abcdefghijkl123456';
    const { deps } = fakeNet({ [secretUrl]: { type: 'application/pdf', body: makePdf(PAGES) } });
    // the URL is refused by net.ts before any request when it carries a configured value
    const res = await fetchDatasheet(repo, 'docs/', { url: secretUrl }, { ...deps, secrets: () => ['abcdefghijkl123456'] });
    expect(res.ok).toBe(false);
    expect(existsSync(path.join(repo, 'docs', 'datasheets.json'))).toBe(false);
  });

  it('the index is pretty-printed with a fixed key order and entries by id', () => {
    const text = serializeIndex({
      version: 1,
      datasheets: [
        { id: 'b-1', url: 'https://x.ti.com/b.pdf', retrievedAt: '2026-01-01T00:00:00Z', cached: false, note: 'n' },
        { cached: true, id: 'a-1', url: 'https://x.ti.com/a.pdf', retrievedAt: '2026-01-01T00:00:00Z', pages: 1 },
      ],
    });
    expect(text.indexOf('"a-1"')).toBeLessThan(text.indexOf('"b-1"'));
    expect(text).toMatch(/"id": "a-1",\n\s+"url"/);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('ids are slugs plus a hash prefix', () => {
    expect(datasheetId({ mpn: 'CL21A106KAYNNNE', url: 'https://x/y.pdf', hash: 'abcdef0123' })).toBe('cl21a106kaynnne-abcdef01');
    expect(datasheetId({ url: 'https://x/Some%20Part.pdf', hash: '0123456789' })).toBe('some-part-01234567');
  });

  it('the datasheet cache is never committed', () => {
    expect(GIT_ADD_EXCLUDES).toContain('.copperhead/datasheets/');
  });
});

describe('pdf text (D7)', () => {
  it('extracts per page and round-trips the cache format', async () => {
    const r = await extractPdfPages(makePdf(PAGES));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages).toHaveLength(2);
    expect(cacheTextToPages(pagesToCacheText(r.pages))).toEqual(r.pages);
  });

  it('refuses bytes that are not a PDF', async () => {
    expect((await extractPdfPages(new TextEncoder().encode('<html>'))).ok).toBe(false);
  });
});

/** Fetch the fixture datasheet into the repo and return its id. */
async function seedDatasheet(): Promise<string> {
  const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf(PAGES) } });
  const res = await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, deps);
  if (!res.ok) throw new Error(res.detail);
  return res.entry.id;
}

async function writeConstraints(reg: Record<string, unknown>): Promise<void> {
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await writeFile(path.join(repo, '.copperhead', 'constraints.json'), JSON.stringify(reg, null, 2));
}

describe('citations are checked offline (D8)', () => {
  it('no citations: nothing checked, ok', async () => {
    expect(await checkCitations(repo, 'docs/')).toEqual({ ok: true, checked: 0, valid: 0, notCheckable: 0, findings: [] });
  });

  it('a quote on its page is valid, whatever its case and spacing', async () => {
    const id = await seedDatasheet();
    await writeConstraints({ 'power.vin_max_V': { max: 5.5, source: 'TPS63020 datasheet', affects: ['U3'], citation: { datasheet: id, page: 1, quote: 'input VOLTAGE range:   1.8 V to 5.5 V' } } });
    const r = await checkCitations(repo, 'docs/');
    expect(r).toMatchObject({ ok: true, checked: 1, valid: 1, notCheckable: 0 });
  });

  it('a quote on another page fails and says where it is', async () => {
    const id = await seedDatasheet();
    await writeConstraints({ 'power.iout': { max: 4, source: 'ds', affects: ['U3'], citation: { datasheet: id, page: 1, quote: 'Output current: 4 A switch current limit' } } });
    const r = await checkCitations(repo, 'docs/');
    expect(r.ok).toBe(false);
    expect(r.findings[0]).toMatchObject({ state: 'quote-not-on-page', severity: 'error', key: 'power.iout', page: 1 });
    expect(r.findings[0]!.detail).toMatch(/it is on page 2/);
  });

  it('a page past the end, a dangling id and a bad shape are errors', async () => {
    const id = await seedDatasheet();
    await writeFile(
      path.join(repo, 'docs', 'parts.citations.json'),
      JSON.stringify({
        citations: [
          { component: 'U3', field: 'voltage', datasheet: id, page: 9, quote: 'x' },
          { component: 'U4', field: 'voltage', datasheet: 'nope-00000000', page: 1, quote: 'x' },
          { component: 'U5', field: 'voltage', datasheet: id, page: 0, quote: 'x' },
        ],
      }),
    );
    const r = await checkCitations(repo, 'docs/');
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => [f.key, f.state])).toEqual([
      ['U3.voltage', 'no-such-page'],
      ['U4.voltage', 'dangling'],
      ['U5.voltage', 'invalid'],
    ]);
  });

  it('no local cache (a fresh clone): not checkable, never an error', async () => {
    const id = await seedDatasheet();
    await writeConstraints({ k: { source: 'ds', affects: [], citation: { datasheet: id, page: 1, quote: 'nothing like this' } } });
    await rm(path.join(repo, '.copperhead', 'datasheets'), { recursive: true });
    const r = await checkCitations(repo, 'docs/');
    expect(r).toMatchObject({ ok: true, checked: 1, valid: 0, notCheckable: 1 });
    expect(r.findings[0]!.state).toBe('not-checkable');
  });

  it('a cached text that no longer matches its hash is an error', async () => {
    const id = await seedDatasheet();
    const entry = (await readIndex(repo, 'docs/'))!.datasheets[0]!;
    await writeFile(cachePaths(repo, entry.pdfSha256!).text, 'tampered');
    await writeConstraints({ k: { source: 'ds', affects: [], citation: { datasheet: id, page: 1, quote: 'x' } } });
    const r = await checkCitations(repo, 'docs/');
    expect(r.ok).toBe(false);
    expect(r.findings[0]!.state).toBe('hash-mismatch');
  });

  it('a citation of a superseded datasheet warns but passes', async () => {
    const id = await seedDatasheet();
    const second = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf([...PAGES, ['Revision B']]) } });
    await fetchDatasheet(repo, 'docs/', { url: DS_URL, mpn: 'TPS63020' }, second.deps);
    await writeConstraints({ k: { source: 'ds', affects: [], citation: { datasheet: id, page: 1, quote: 'Input voltage range' } } });
    const r = await checkCitations(repo, 'docs/');
    expect(r.ok).toBe(true);
    expect(r.findings[0]).toMatchObject({ state: 'superseded', severity: 'warning' });
  });

  it('shape rules', () => {
    expect(citationProblem({ datasheet: 'a', page: 1, quote: 'q' })).toBeNull();
    expect(citationProblem({ datasheet: 'a', page: 1.5, quote: 'q' })).toMatch(/page/);
    expect(citationProblem({ datasheet: 'a', page: 1, quote: 'x'.repeat(301) })).toMatch(/300/);
    expect(citationProblem('a')).toMatch(/object/);
  });
});

describe('check reports citations (D8, AC-2.1)', () => {
  it('a wrong quote fails check; a proven one passes', async () => {
    const id = await seedDatasheet();
    await writeConstraints({ k: { source: 'ds', affects: [], citation: { datasheet: id, page: 2, quote: 'Input voltage range' } } });
    const logs: string[] = [];
    const bad = await runCheck(repo, (s) => logs.push(s));
    expect(bad.ok).toBe(false);
    expect(bad.citations.findings[0]!.state).toBe('quote-not-on-page');
    expect(logs.join('\n')).toMatch(/citations ✗ 0 of 1 proven/);
    await writeConstraints({ k: { source: 'ds', affects: [], citation: { datasheet: id, page: 1, quote: 'Input voltage range' } } });
    const good = await runCheck(repo, () => {});
    expect(good.citations).toMatchObject({ ok: true, valid: 1 });
  });
});

async function makeCtx(): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'test-run',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: false,
    changeId: null,
    proposalValidated: false,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    lastLegibility: null,
    lastScore: null,
    repairCycles: 0,
    finishRequest: null,
  } as RunContext;
}

describe('fetch_datasheet is gated by omission (D2)', () => {
  it('absent without research.enabled, present with it', async () => {
    const off = await makeCtx();
    expect(availableTools(off).map((t) => t.name)).not.toContain('fetch_datasheet');
    expect((await dispatchToolResult(off, 'fetch_datasheet', { url: DS_URL })).ok).toBe(false);
    await mkdir(path.join(repo, '.copperhead'), { recursive: true });
    await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ research: { enabled: true, maxDatasheets: 1 } }));
    const on = await makeCtx();
    expect(availableTools(on).map((t) => t.name)).toContain('fetch_datasheet');
  });

  it('config: unknown and malformed keys are dropped', () => {
    expect(sanitizeResearchConfig({ enabled: true, allowHosts: ['*.ti.com', 'bad host', 3], maxPdfMB: 99, maxDatasheets: 0 })).toEqual({ enabled: true, allowHosts: ['*.ti.com'] });
    expect(sanitizeResearchConfig({ enabled: 'yes' })).toEqual({ enabled: false });
    expect(sanitizeResearchConfig(null)).toBeUndefined();
  });
});

describe('copperhead datasheets fetch (D12)', () => {
  it('refills a missing cache from the index, so citations become checkable again', async () => {
    const id = await seedDatasheet();
    await rm(path.join(repo, '.copperhead', 'datasheets'), { recursive: true });
    const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf(PAGES) } });
    expect(await refetchDatasheets(repo, 'docs/', [], deps)).toEqual([{ id, result: 'cached', detail: '2 pages' }]);
    await writeConstraints({ k: { source: 'ds', affects: [], citation: { datasheet: id, page: 1, quote: 'Input voltage range' } } });
    expect((await checkCitations(repo, 'docs/')).valid).toBe(1);
  });

  it('does not cache a file whose bytes changed upstream', async () => {
    const id = await seedDatasheet();
    await rm(path.join(repo, '.copperhead', 'datasheets'), { recursive: true });
    const { deps } = fakeNet({ [DS_URL]: { type: 'application/pdf', body: makePdf([['different']]) } });
    const lines = await refetchDatasheets(repo, 'docs/', [id], deps);
    expect(lines[0]).toMatchObject({ id, result: 'changed' });
    expect(existsSync(path.join(repo, '.copperhead', 'datasheets'))).toBe(false);
  });

  it('names an unknown id even when there is no index yet', async () => {
    expect(await refetchDatasheets(repo, 'docs/', ['nope'], fakeNet({}).deps)).toEqual([{ id: 'nope', result: 'failed', detail: 'no such id in the index' }]);
    expect(await refetchDatasheets(repo, 'docs/', [], fakeNet({}).deps)).toEqual([]);
  });

  it('names an unknown id', async () => {
    await seedDatasheet();
    expect(await refetchDatasheets(repo, 'docs/', ['nope'], fakeNet({}).deps)).toContainEqual({ id: 'nope', result: 'failed', detail: 'no such id in the index' });
  });
});

describe('the run stays inside its profile', () => {
  it('a research run and a web-evidence run differ only in their limits', () => {
    const run = new WebEvidenceRun({ profile: researchProfile(), allowHosts: ['*.ti.com'] });
    try {
      expect(run.checkUrl('http://www.ti.com/a.pdf').ok).toBe(false);
      expect(run.checkUrl('https://www.ti.com/a.pdf').ok).toBe(true);
      const off = run.checkUrl('https://ti.com/a.pdf');
      expect(off.ok).toBe(false);
      if (!off.ok) expect(off.detail).toMatch(/research\.allowHosts/);
    } finally {
      run.close();
    }
  });
});
