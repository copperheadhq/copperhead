/**
 * `parts verify --web` end to end (add-part-verification step 3: the record,
 * the run with a pluggable finder, offline replay and the per-URL merge).
 * The real web-evidence profile, evidence store and checker run against a
 * local server; the finder is scripted, as the provider sessions land later.
 */
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { parseRecordFile, type VerificationFile } from '../src/research/record.js';
import { targetsOf } from '../src/research/target.js';
import { runPartsVerify, VerifyUsageError, type VerifyOptions } from '../src/research/verify.js';
import type { Finder, FinderInput } from '../src/research/web/finder.js';
import { flat, flatJson } from './helpers/flat-manifest.js';

const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'web', name));

// ---- a local server standing in for the web ----

let server: Server;
let base: string;
const routes = new Map<string, (res: ServerResponse) => void>();
let hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hits.push(url.pathname);
    const route = routes.get(url.pathname);
    if (route) return route(res);
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const serve = (p: string, body: Buffer | string, status = 200, type = 'text/html; charset=utf-8') => routes.set(p, (res) => res.writeHead(status, { 'content-type': type }).end(body));

// ---- a repo with a version 2 manifest ----

let repo: string;
beforeEach(async () => {
  routes.clear();
  hits = [];
  repo = await mkdtemp(path.join(tmpdir(), 'ch-verify-'));
  await mkdir(path.join(repo, 'docs'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

type Obj = Record<string, unknown>;
const C5 = (ref = 'C5', extra: Obj = {}): Obj => ({
  ref,
  value: '10uF',
  footprint: 'Capacitor_SMD:C_0805_2012Metric',
  rationale: 'bulk',
  category: 'capacitor',
  manufacturer: 'Samsung Electro-Mechanics',
  mpn: 'CL21A106KAYNNNE',
  specs: { technology: 'mlcc', voltage: '25V', tolerance: '±10%', dielectric: 'X5R' },
  ...extra,
});
const R3 = (extra: Obj = {}): Obj => ({
  ref: 'R3',
  value: '10k',
  footprint: 'Resistor_SMD:R_0603_1608Metric',
  category: 'resistor',
  manufacturer: 'Yageo',
  mpn: 'RC0603FR-0710KL',
  specs: { type: 'general', tolerance: '±1%', power: '0.1W', composition: 'thick' },
  ...extra,
});
const writeManifest = (parts: Obj[]) => writeFile(path.join(repo, 'docs', 'parts.intent.json'), `${flatJson({ version: 2, parts })}\n`);
const recordText = () => readFile(path.join(repo, 'docs', 'parts.verification.json'), 'utf8');
const record = async (): Promise<VerificationFile> => parseRecordFile(await recordText());

// ---- a scripted finder ----

class ScriptedFinder implements Finder {
  readonly id = { provider: 'test', model: 'scripted-1' };
  inputs: FinderInput[] = [];
  corrections: (string | undefined)[] = [];
  constructor(private readonly answer: (input: FinderInput, call: number) => unknown) {}
  async find(input: FinderInput, correction?: string): Promise<unknown> {
    this.inputs.push(input);
    this.corrections.push(correction);
    return this.answer(input, this.inputs.length);
  }
}

const SHOP = 'https://shop.test/p/C5';
const MAKER = 'https://maker.test/C5';
const BAD = 'https://reseller.test/C5';
const RES = 'https://shop.test/p/R3';

/** Every field of C5 on one page, with the quotes the fixture page holds. */
const c5Candidates = (url: string) => [
  { field: 'mpn', url, quote: 'CL21A106KAYNNNE' },
  { field: 'package', url, quote: 'Package / Case 0805 (2012 Metric)' },
  { field: 'capacitance', url, quote: 'Capacitance 10 µF' },
  { field: 'voltage', url, quote: 'Voltage - Rated 25V' },
  { field: 'tolerance', url, quote: 'Tolerance ±10%' },
  { field: 'dielectric', url, quote: 'Temperature Coefficient X5R' },
];
const r3Candidates = [
  { field: 'resistance', url: RES, quote: 'Resistance 10 kOhms' },
  { field: 'tolerance', url: RES, quote: 'Tolerance ±1%' },
];
const MISMATCH_PAGE = '<html><body><h1>CL21A106KAYNNNE</h1><p>Samsung Electro-Mechanics</p><table><tr><td>Rated Voltage</td><td>16V</td></tr></table></body></html>';

function run(finder: Finder | null, extra: Partial<VerifyOptions> = {}) {
  const clock = { t: Date.parse('2026-12-24T09:00:00Z') };
  return runPartsVerify({
    repoRoot: repo,
    web: true,
    finder,
    now: () => clock.t,
    secrets: () => [],
    net: {
      transport: (url, init) => {
        const u = new URL(url);
        return fetch(`${base}/${u.hostname}${u.pathname}${u.search}`, init);
      },
      resolve: async () => ['93.184.216.34'],
      sleep: async (ms) => {
        clock.t += ms;
      },
      rng: () => 0,
    },
    ...extra,
  });
}

/** An offline replay whose network would throw if touched. */
const replay = (extra: Partial<VerifyOptions> = {}) =>
  runPartsVerify({
    repoRoot: repo,
    offline: true,
    secrets: () => [],
    net: {
      transport: () => {
        throw new Error('the network was called during an offline replay');
      },
    },
    ...extra,
  });

describe('a web-only run', () => {
  it('every page agrees: WEB-MATCH, the part stays UNCONFIRMED (web-only), and the record holds each URL and quote', async () => {
    await writeManifest([C5()]);
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    serve('/maker.test/C5', fixture('distributor-mlcc.html'));
    const finder = new ScriptedFinder(() => ({ candidates: [...c5Candidates(SHOP), ...c5Candidates(MAKER).slice(3, 4)] }));
    const res = await run(finder);
    expect(res.exitCode).toBe(0);
    const part = res.parts[0]!;
    expect(part).toMatchObject({ component: 'CL21A106KAYNNNE', refs: ['C5'], status: 'UNCONFIRMED', reasons: ['web-only'], web: 'WEB-MATCH' });
    expect(part.webProofs.filter((w) => w.field === 'voltage').map((w) => [w.url, w.quote])).toEqual([
      [MAKER, 'Voltage - Rated 25V'],
      [SHOP, 'Voltage - Rated 25V'],
    ]);
    const file = await record();
    expect(file.records).toHaveLength(1);
    const rec = file.records[0]!;
    expect(rec).toMatchObject({ component: 'CL21A106KAYNNNE', status: 'UNCONFIRMED', reasons: ['web-only'], web: 'WEB-MATCH', asOf: '2026-12-24T09:00:00.000Z' });
    expect(rec.lookups.map((l) => l.query.url)).toEqual([MAKER, SHOP]);
    expect(rec.lookups[1]!.finder).toEqual({ provider: 'test', model: 'scripted-1' });
    const voltage = rec.facts.find((f) => f.field === 'voltage')!;
    expect(voltage).toMatchObject({ source: 'web', raw: '25V', value: 25, locator: { kind: 'text-quote', quote: 'Voltage - Rated 25V', extractor: { name: 'html-text', version: 1 } } });
    // the page bytes stay local
    const stored = await readFile(path.join(repo, '.copperhead', 'evidence', 'objects', 'sha256', voltage.evidence.slice(0, 2), voltage.evidence));
    expect(Buffer.compare(stored, fixture('distributor-mlcc.html'))).toBe(0);
    expect((await recordText()).split('\n').length).toBeGreaterThan(20);
  });

  it('the finder is told the identity and the fields wanted, never a spec value from the manifest', async () => {
    await writeManifest([C5()]);
    const finder = new ScriptedFinder(() => ({ candidates: [] }));
    await run(finder);
    const input = finder.inputs[0]!;
    expect(input).toMatchObject({ category: 'capacitor', mpn: 'CL21A106KAYNNNE', manufacturer: 'Samsung Electro-Mechanics' });
    expect(input.fields.map((f) => f.name)).toEqual(['mpn', 'manufacturer', 'package', 'capacitance', 'voltage', 'tolerance', 'dielectric']);
    expect(input.fields.find((f) => f.name === 'voltage')!.hints).toContain('rated voltage');
    const text = JSON.stringify(input);
    for (const v of ['25V', '25 V', '10uF', '10µF', '±10%', 'X5R', 'mlcc', 'bulk', '0805']) expect(text).not.toContain(v);
  });

  it('a page disagrees: WEB-MISMATCH, the status is not CONFLICT, and the run exits 1 naming the URL and quote', async () => {
    await writeManifest([C5()]);
    serve('/reseller.test/C5', MISMATCH_PAGE);
    const finder = new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] }));
    const res = await run(finder);
    expect(res.exitCode).toBe(1);
    expect(res.parts[0]).toMatchObject({ status: 'UNCONFIRMED', web: 'WEB-MISMATCH' });
    expect(res.parts[0]!.webProofs.find((w) => w.field === 'voltage')).toMatchObject({ result: 'mismatch', url: BAD, quote: 'Rated Voltage 16V', raw: '16V' });
  });

  it('forty capacitors on one component are searched once and get one record', async () => {
    await writeManifest(Array.from({ length: 40 }, (_, i) => C5(`C${i + 1}`)));
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    const finder = new ScriptedFinder(() => ({ candidates: c5Candidates(SHOP) }));
    const res = await run(finder);
    expect(finder.inputs).toHaveLength(1);
    expect(res.parts).toHaveLength(1);
    expect(res.parts[0]!.refs).toHaveLength(40);
    expect((await record()).records).toHaveLength(1);
    expect(hits.filter((h) => h === '/shop.test/p/C5')).toHaveLength(1);
  });

  it('notes that the #535 check needs a supplier source for a part with an LCSC number', async () => {
    await writeManifest([C5('C5', { suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }] })]);
    const res = await run(new ScriptedFinder(() => ({ candidates: [] })));
    expect(res.parts[0]!.notes.join('\n')).toMatch(/LCSC number C15850.*#535 check.*needs a supplier source/);
  });
});

describe('the finder output is held to its schema', () => {
  it('invalid twice: every web field is unknown (finder-invalid), no fact is recorded, and the second ask carried the reason', async () => {
    await writeManifest([C5()]);
    const finder = new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: SHOP, quote: 'Voltage - Rated 25V', value: '25V' }] }));
    const res = await run(finder);
    expect(finder.inputs).toHaveLength(2);
    expect(finder.corrections[1]).toMatch(/unknown key\(s\) "value"/);
    const rec = (await record()).records[0]!;
    expect(rec.facts).toEqual([]);
    expect(rec.verdicts.map((v) => [v.field, v.result, v.reason])).toEqual(
      ['mpn', 'manufacturer', 'package', 'capacitance', 'voltage', 'tolerance', 'dielectric'].map((f) => [f, 'unknown', 'finder-invalid']),
    );
    expect(res.parts[0]!.web).toBe('WEB-PARTIAL');
  });

  it('a corrected second answer is used', async () => {
    await writeManifest([C5()]);
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    const finder = new ScriptedFinder((_, call) => (call === 1 ? { candidates: 'none' } : { candidates: c5Candidates(SHOP) }));
    const res = await run(finder);
    expect(finder.inputs).toHaveLength(2);
    expect(res.parts[0]!.web).toBe('WEB-MATCH');
  });

  it.each([
    ['a field that was not asked for', { candidates: [{ field: 'lifecycle', url: SHOP, quote: 'Active' }] }, /was not asked for/],
    ['a quote over 300 characters', { candidates: [{ field: 'voltage', url: SHOP, quote: 'x'.repeat(301) }] }, /quote must be 1 to 300/],
    ['four candidates for one field', { candidates: [1, 2, 3, 4].map((n) => ({ field: 'voltage', url: `${SHOP}${n}`, quote: 'Voltage - Rated 25V' })) }, /more than 3 candidates/],
    ['nine URLs', { candidates: ['mpn', 'manufacturer', 'package'].flatMap((f) => [1, 2, 3].map((n) => ({ field: f, url: `https://s${n}${f}.test/`, quote: 'q' }))) }, /more than 8 distinct URLs/],
  ])('refuses %s', async (_, answer, why) => {
    await writeManifest([C5()]);
    const finder = new ScriptedFinder(() => answer);
    await run(finder);
    expect(finder.corrections[1]).toMatch(why);
  });
});

describe('offline replay', () => {
  it('replays a web run byte for byte, with no finder and no network', async () => {
    await writeManifest([C5(), R3()]);
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    serve('/shop.test/p/R3', fixture('distributor-resistor.html'));
    serve('/reseller.test/C5', MISMATCH_PAGE);
    const finder = new ScriptedFinder((input) => ({ candidates: input.mpn === 'RC0603FR-0710KL' ? r3Candidates : [...c5Candidates(SHOP), { field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] }));
    await run(finder);
    const online = await recordText();
    const res = await replay();
    expect(res.exitCode).toBe(1); // the mismatch replays too
    expect(res.offline).toBe(true);
    expect(await recordText()).toBe(online);
  });

  it('a missing page object makes its facts unknown (evidence-missing) instead of keeping them', async () => {
    await writeManifest([C5()]);
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    await run(new ScriptedFinder(() => ({ candidates: c5Candidates(SHOP) })));
    await rm(path.join(repo, '.copperhead', 'evidence', 'objects'), { recursive: true });
    const res = await replay();
    expect(res.parts[0]!.web).toBe('WEB-PARTIAL');
    expect((await record()).records[0]!.verdicts.every((v) => v.reason === 'evidence-missing')).toBe(true);
  });

  it('leaves a stale record alone and says so', async () => {
    await writeManifest([C5()]);
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    const before = await recordText();
    await writeManifest([C5('C5', { specs: { technology: 'mlcc', voltage: '50V', tolerance: '±10%', dielectric: 'X5R' } })]);
    const res = await replay();
    expect(res.parts[0]).toMatchObject({ skipped: 'stale' });
    expect(await recordText()).toBe(before);
  });
});

describe('the per-URL merge cannot clear a mismatch by asking again (D24)', () => {
  it('re-fetches the recorded page first; a finder that now proposes only a matching page leaves the mismatch standing', async () => {
    await writeManifest([C5()]);
    serve('/reseller.test/C5', MISMATCH_PAGE);
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    await run(new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] })));
    hits = [];
    const res = await run(new ScriptedFinder(() => ({ candidates: c5Candidates(SHOP) })), { names: ['C5'] });
    expect(hits).toContain('/reseller.test/C5');
    expect(hits.indexOf('/reseller.test/C5')).toBeLessThan(hits.indexOf('/shop.test/p/C5'));
    expect(res.exitCode).toBe(1);
    expect(res.parts[0]!.web).toBe('WEB-MISMATCH');
    expect(res.parts[0]!.webProofs.find((w) => w.result === 'mismatch')).toMatchObject({ url: BAD, quote: 'Rated Voltage 16V' });
  });

  it('a page that no longer holds its quote drops that fact and says the page changed', async () => {
    await writeManifest([C5()]);
    serve('/reseller.test/C5', MISMATCH_PAGE);
    await run(new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] })));
    serve('/reseller.test/C5', MISMATCH_PAGE.replace('16V', '25V'));
    const res = await run(new ScriptedFinder(() => ({ candidates: [] })));
    expect(res.parts[0]!.web).not.toBe('WEB-MISMATCH');
    expect(res.parts[0]!.notes.join('\n')).toMatch(/the page changed: https:\/\/reseller\.test\/C5 no longer supports its voltage fact \(quote-not-found\)/);
    expect(res.exitCode).toBe(0);
  });

  it('keeps a recorded page that could not be re-fetched (5xx) and its mismatch', async () => {
    await writeManifest([C5()]);
    serve('/reseller.test/C5', MISMATCH_PAGE);
    await run(new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] })));
    serve('/reseller.test/C5', 'down', 503, 'text/plain');
    const res = await run(new ScriptedFinder(() => ({ candidates: [] })), { net: { ...netFor(), retries: 0 } });
    expect(res.parts[0]!.web).toBe('WEB-MISMATCH');
    expect(res.parts[0]!.notes.join('\n')).toMatch(/kept https:\/\/reseller\.test\/C5 as recorded: it could not be re-fetched/);
  });

  it('a changed part drops its earlier web evidence and says so', async () => {
    await writeManifest([C5()]);
    serve('/reseller.test/C5', MISMATCH_PAGE);
    await run(new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] })));
    await writeManifest([C5('C5', { specs: { technology: 'mlcc', voltage: '16V', tolerance: '±10%', dielectric: 'X5R' } })]);
    hits = [];
    const res = await run(new ScriptedFinder(() => ({ candidates: [] })));
    expect(hits).not.toContain('/reseller.test/C5');
    expect(res.parts[0]!.notes.join('\n')).toMatch(/part data changed since its last verification: its earlier web evidence is dropped/);
    expect((await record()).records[0]!.lookups.filter((l) => l.query.url)).toEqual([]);
  });

  it('keeps at most 8 pages, dropping the oldest without a mismatch and never the mismatch', async () => {
    await writeManifest([C5()]);
    serve('/reseller.test/C5', MISMATCH_PAGE);
    for (let n = 1; n <= 8; n++) serve(`/s${n}.test/C5`, fixture('distributor-mlcc.html'));
    await run(new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 16V' }] })));
    const res = await run(new ScriptedFinder(() => ({ candidates: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ ...c5Candidates(SHOP)[[0, 2, 4][Math.floor((n - 1) / 3)]!]!, url: `https://s${n}.test/C5` })) })));
    const urls = (await record()).records[0]!.lookups.map((l) => l.query.url);
    expect(urls).toHaveLength(8);
    expect(urls).toContain(BAD);
    expect(res.parts[0]!.web).toBe('WEB-MISMATCH');
    expect(res.parts[0]!.notes.join('\n')).toMatch(/a part keeps at most 8 pages/);
  });
});

describe('partial runs and the record file', () => {
  it('a run limited to R3 leaves C5\'s record byte-identical', async () => {
    await writeManifest([C5(), R3()]);
    serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    serve('/shop.test/p/R3', fixture('distributor-resistor.html'));
    const finder = new ScriptedFinder((input) => ({ candidates: input.mpn === 'RC0603FR-0710KL' ? r3Candidates : c5Candidates(SHOP) }));
    await run(finder);
    const c5Before = JSON.stringify((await record()).records.find((r) => r.component === 'CL21A106KAYNNNE'));
    const textBefore = await recordText();
    serve('/shop.test/p/R3', fixture('distributor-resistor.html').toString().replace('±1%', '±5%'));
    await run(finder, { names: ['R3'] });
    const after = await record();
    expect(JSON.stringify(after.records.find((r) => r.component === 'CL21A106KAYNNNE'))).toBe(c5Before);
    // the diff stays inside R3's record: C5's lines come first and are unchanged
    const c5Lines = textBefore.split('\n').slice(0, textBefore.split('\n').findIndex((l) => l.includes('"component": "RC0603FR-0710KL"')));
    expect((await recordText()).split('\n').slice(0, c5Lines.length)).toEqual(c5Lines);
  });

  it('names an unknown ref and writes nothing', async () => {
    await writeManifest([C5()]);
    await expect(run(new ScriptedFinder(() => ({ candidates: [] })), { names: ['Q9'] })).rejects.toThrow(/not in docs\/parts\.intent\.json as a verifiable ref or component: Q9/);
  });

  it('--web-limit searches that many parts; the rest are UNCONFIRMED (quota) and the next run starts with them', async () => {
    const mpns = ['GRM1', 'GRM2', 'GRM3', 'GRM4', 'GRM5'];
    await writeManifest(mpns.map((m, i) => C5(`C${i + 1}`, { mpn: m })));
    const finder = new ScriptedFinder(() => ({ candidates: [] }));
    const first = await run(finder, { webLimit: 2 });
    expect(finder.inputs.map((i) => i.mpn)).toEqual(['GRM1', 'GRM2']);
    expect(first.parts.filter((p) => p.skipped === 'quota').map((p) => [p.component, p.reasons])).toEqual(['GRM3', 'GRM4', 'GRM5'].map((c) => [c, ['quota']]));
    expect(first.exitCode).toBe(0);
    expect((await run(finder, { webLimit: 2, strict: true })).exitCode).toBe(1);
    expect(finder.inputs.slice(2).map((i) => i.mpn)).toEqual(['GRM3', 'GRM4']);
  });

  it('--dry-run reports and writes nothing', async () => {
    await writeManifest([C5()]);
    const res = await run(new ScriptedFinder(() => ({ candidates: [] })), { dryRun: true });
    expect(res.written).toBe(false);
    await expect(recordText()).rejects.toThrow(/ENOENT/);
  });

  it('leaves the manifest untouched', async () => {
    await writeManifest([C5()]);
    const before = await readFile(path.join(repo, 'docs', 'parts.intent.json'), 'utf8');
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    expect(await readFile(path.join(repo, 'docs', 'parts.intent.json'), 'utf8')).toBe(before);
  });
});

describe('usage errors exit 2 and write nothing', () => {
  it.each([
    ['--offline with --web', { offline: true, web: true }, /cannot be combined/],
    ['--web with no provider that can search', { finder: null }, /needs a provider that can search the web.*anthropic.*codex/],
    ['an online run with no source', { web: false }, /no source to check against/],
    ['a supplier source this version lacks', { sources: ['digikey'] }, /source "digikey" is not available/],
    ['a bad --as-of', { asOf: 'yesterday' }, /--as-of "yesterday" is not a date/],
    ['a bad --web-limit', { webLimit: 0 }, /--web-limit must be/],
  ])('%s', async (_, extra, why) => {
    await writeManifest([C5()]);
    const err = await run(new ScriptedFinder(() => ({ candidates: [] })), extra as Partial<VerifyOptions>).catch((e: Error) => e);
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as Error).message).toMatch(why);
    await expect(recordText()).rejects.toThrow(/ENOENT/);
  });

  it('a version 1 manifest', async () => {
    await writeFile(path.join(repo, 'docs', 'parts.intent.json'), JSON.stringify({ version: 1, parts: [{ ref: 'C5', value: '10uF' }] }));
    await expect(run(new ScriptedFinder(() => ({ candidates: [] })))).rejects.toThrow(/version 1/);
  });
});

describe('the input digest covers what is verified and nothing else (D10)', () => {
  const digest = (parts: Obj[]) => targetsOf(parseManifest(flatJson({ version: 2, parts })).manifest!).targets[0]!.inputDigest;
  const base = digest([C5()]);
  it.each([
    ['a reworded rationale', [C5('C5', { rationale: 'decoupling for the regulator' })]],
    ['another group', [C5('C5', { group: 'Power' })]],
    ['dnp', [C5('C5', { dnp: true })]],
    ['an added ref', [C5('C5'), C5('C6')]],
  ])('%s keeps it', (_, parts) => {
    expect(digest(parts)).toBe(base);
  });
  it.each([
    ['the value 10uF to 22uF', [C5('C5', { value: '22uF' })]],
    ['the voltage', [C5('C5', { specs: { technology: 'mlcc', voltage: '16V', tolerance: '±10%', dielectric: 'X5R' } })]],
    ['the MPN', [C5('C5', { mpn: 'CL21A106KOQNNNE' })]],
    ['an 0805 land pattern to an 0603 one', [C5('C5', { footprint: 'Capacitor_SMD:C_0603_1608Metric' })]],
    ['a supplier number', [C5('C5', { suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }] })]],
  ])('%s changes it', (_, parts) => {
    expect(digest(parts)).not.toBe(base);
  });
  it('flat() keeps the 40-ref manifest to one component (sanity)', () => {
    expect(Object.keys((flat({ version: 2, parts: [C5('C1'), C5('C2')] }) as { components: Obj }).components)).toHaveLength(1);
  });
});

/** The helper's net dependencies, for a test that overrides one option. */
function netFor(): NonNullable<VerifyOptions['net']> {
  const clock = { t: Date.parse('2026-12-24T09:00:00Z') };
  return {
    transport: (url, init) => {
      const u = new URL(url);
      return fetch(`${base}/${u.hostname}${u.pathname}${u.search}`, init);
    },
    resolve: async () => ['93.184.216.34'],
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    rng: () => 0,
  };
}
