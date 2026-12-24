/**
 * The network half of the web check (add-part-verification D21 steps 1 to 4):
 * candidates in, fetched and stored pages, proofs out. The real `web-evidence`
 * profile and evidence store run against a local server; only the transport
 * and DNS are pointed at it, as in research-net.test.ts.
 */
import { readFileSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { footprintCase } from '../src/kicad/parts/agree.js';
import { fieldOf, parseField, type SpecValue } from '../src/kicad/parts/categories.js';
import { EvidenceStore } from '../src/research/evidence.js';
import { WebEvidenceRun } from '../src/research/net.js';
import { checkCandidates } from '../src/research/web/checker.js';
import type { WebTarget } from '../src/research/web/prove.js';

const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'web', name));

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

let repo: string;
beforeEach(async () => {
  routes.clear();
  hits = [];
  repo = await mkdtemp(path.join(tmpdir(), 'ch-webcheck-'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const serve = (p: string, type: string, body: Buffer | string, status = 200) => routes.set(p, (res) => res.writeHead(status, { 'content-type': type }).end(body));

function deps(secrets: string[] = []) {
  const clock = { t: Date.parse('2026-12-17T10:00:00Z') };
  const net = new WebEvidenceRun({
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
    secrets: () => secrets,
  });
  return { net, store: new EvidenceStore(repo, { secrets: () => secrets }) };
}

const spec = (f: string, v: string): SpecValue => {
  const r = parseField(fieldOf('capacitor', f)!, v);
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const C5: WebTarget = {
  component: 'cap-10u-0805',
  category: 'capacitor',
  discriminator: 'mlcc',
  mpn: 'CL21A106KAYNNNE',
  manufacturer: 'Samsung Electro-Mechanics',
  specs: { technology: spec('technology', 'mlcc'), capacitance: spec('capacitance', '10uF'), voltage: spec('voltage', '25V'), tolerance: spec('tolerance', '±10%'), dielectric: spec('dielectric', 'X5R') },
  footprintCase: footprintCase('Capacitor_SMD:C_0805_2012Metric'),
};

describe('fetch, store, prove', () => {
  it('fetches each URL once, stores the bytes, and proves every field pinned to it', async () => {
    serve('/shop.test/p/C5', 'text/html; charset=utf-8', fixture('distributor-mlcc.html'));
    const d = deps();
    const url = 'https://shop.test/p/C5';
    const out = await checkCandidates(C5, [
      { field: 'voltage', url, quote: 'Voltage - Rated 25V' },
      { field: 'capacitance', url, quote: 'Capacitance 10 µF' },
      { field: 'package', url, quote: 'Package / Case 0805 (2012 Metric)' },
      { field: 'mpn', url, quote: 'CL21A106KAYNNNE' },
    ], d);
    expect(hits.filter((h) => h === '/shop.test/p/C5')).toHaveLength(1);
    expect(out.lookups).toEqual([{ source: 'web', url, fields: ['voltage', 'capacitance', 'package', 'mpn'], status: 200, evidence: expect.stringMatching(/^[0-9a-f]{64}$/), contentType: 'text/html; charset=utf-8', retrievedAt: '2026-12-17T10:00:01.000Z' }]); // robots.txt first, then one second's pacing
    const stored = await d.store.read(out.lookups[0]!.evidence!);
    expect(stored.ok && Buffer.compare(Buffer.from(stored.body), fixture('distributor-mlcc.html'))).toBe(0);
    const byField = Object.fromEntries(out.proofs.map((p) => [p.field, p]));
    expect(Object.keys(byField).sort()).toEqual(['capacitance', 'manufacturer', 'mpn', 'package', 'voltage']);
    for (const f of ['voltage', 'capacitance', 'package', 'mpn', 'manufacturer']) expect(byField[f]).toMatchObject({ url, result: 'match', fact: { evidence: out.lookups[0]!.evidence } });
    expect(out.notes).toEqual([]);
  });

  it('records the final URL of a redirect; the proof link stays the URL the finder gave', async () => {
    routes.set('/shop.test/old', (res) => res.writeHead(301, { location: '/new' }).end());
    serve('/shop.test/new', 'text/html', fixture('distributor-mlcc.html'));
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'https://shop.test/old', quote: 'Voltage - Rated 25V' }], deps());
    expect(out.lookups[0]).toMatchObject({ url: 'https://shop.test/old', finalUrl: 'https://shop.test/new', status: 200 });
    expect(out.proofs.find((p) => p.field === 'voltage')!.fact!.locator.url).toBe('https://shop.test/old');
  });

  it('notes once that the #535 check needs a supplier source when the part has an LCSC number', async () => {
    const out = await checkCandidates({ ...C5, lcsc: 'C15850' }, [], deps());
    expect(out.notes).toEqual([expect.stringContaining('C15850')]);
    expect(out.notes[0]).toContain('#535');
  });
});

describe('a page that proves nothing says why', () => {
  it('url-refused: an http URL is never fetched', async () => {
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'http://shop.test/p', quote: 'x' }], deps());
    expect(out.lookups[0]).toMatchObject({ status: null, reason: 'url-refused' });
    expect(out.proofs).toEqual([expect.objectContaining({ field: 'voltage', result: 'unknown', reason: 'url-refused' })]);
    expect(hits).toEqual([]);
  });

  it('robots-disallowed: the page is not fetched', async () => {
    serve('/shop.test/robots.txt', 'text/plain', 'User-agent: *\nDisallow: /p\n');
    serve('/shop.test/p/C5', 'text/html', fixture('distributor-mlcc.html'));
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'https://shop.test/p/C5', quote: 'Voltage - Rated 25V' }], deps());
    expect(out.proofs[0]).toMatchObject({ reason: 'robots-disallowed' });
    expect(hits).not.toContain('/shop.test/p/C5');
  });

  it('http-404: the response is stored as evidence and its candidates are unknown', async () => {
    const d = deps();
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'https://shop.test/gone', quote: 'x' }], d);
    expect(out.lookups[0]).toMatchObject({ status: 404, reason: 'http-404', evidence: expect.any(String) });
    expect((await d.store.read(out.lookups[0]!.evidence!)).ok).toBe(true);
    expect(out.proofs[0]).toMatchObject({ result: 'unknown', reason: 'http-404' });
  });

  it('pdf-not-supported: a datasheet PDF is stored but not read yet', async () => {
    serve('/maker.test/ds.pdf', 'application/pdf', '%PDF-1.7 Voltage - Rated 25V');
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'https://maker.test/ds.pdf', quote: 'Voltage - Rated 25V' }], deps());
    expect(out.lookups[0]).toMatchObject({ status: 200, reason: 'pdf-not-supported', evidence: expect.any(String) });
    expect(out.proofs[0]).toMatchObject({ reason: 'pdf-not-supported' });
  });

  it('evidence-refused: a page echoing a configured credential is not stored and proves nothing', async () => {
    serve('/shop.test/leak', 'text/html', '<h1>CL21A106KAYNNNE</h1><p>Voltage - Rated 25V</p><p>key=digikey-client-0123456789</p>');
    const d = deps(['digikey-client-0123456789']);
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'https://shop.test/leak', quote: 'Voltage - Rated 25V' }], d);
    expect(out.proofs[0]).toMatchObject({ reason: 'evidence-refused' });
    expect(existsSync(path.join(repo, '.copperhead', 'evidence', 'objects'))).toBe(false);
    expect(existsSync(path.join(repo, '.copperhead', 'evidence', 'index.jsonl')) ? await readFile(path.join(repo, '.copperhead', 'evidence', 'index.jsonl'), 'utf8') : '').toBe('');
  });

  it('not-this-part: a page about another part gives identity unknown and no fact', async () => {
    serve('/shop.test/other', 'text/html', fixture('other-part.html'));
    const out = await checkCandidates(C5, [{ field: 'voltage', url: 'https://shop.test/other', quote: 'Drain-Source Voltage 30V' }], deps());
    expect(out.proofs.map((p) => [p.field, p.reason])).toEqual([['mpn', 'not-this-part'], ['manufacturer', 'not-this-part'], ['voltage', 'not-this-part']]);
    expect(out.proofs.every((p) => !p.fact)).toBe(true);
  });
});
