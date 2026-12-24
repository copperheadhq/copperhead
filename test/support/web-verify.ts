/**
 * A harness for `parts verify --web` and what reads its record: a local HTTP
 * server standing in for the web (every host is routed by path, as
 * `/<host><path>`), a temp repo with a version 2 manifest, a scripted finder,
 * and `run` / `replay` helpers with a pinned clock. Call `webVerifyHarness()`
 * once at the top of a test file; it registers its own hooks.
 */
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { parseRecordFile, type VerificationFile } from '../../src/research/record.js';
import { runPartsVerify, type VerifyOptions } from '../../src/research/verify.js';
import type { Finder, FinderInput } from '../../src/research/web/finder.js';
import { flatJson } from '../helpers/flat-manifest.js';

export type Obj = Record<string, unknown>;

export const fixture = (name: string): Buffer => readFileSync(path.join(__dirname, '..', 'fixtures', 'web', name));

/** The run clock every helper starts from. */
export const RUN_AT = Date.parse('2026-12-24T09:00:00Z');

export const C5 = (ref = 'C5', extra: Obj = {}): Obj => ({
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

export const R3 = (extra: Obj = {}): Obj => ({
  ref: 'R3',
  value: '10k',
  footprint: 'Resistor_SMD:R_0603_1608Metric',
  category: 'resistor',
  manufacturer: 'Yageo',
  mpn: 'RC0603FR-0710KL',
  specs: { type: 'general', tolerance: '±1%', power: '0.1W', composition: 'thick' },
  ...extra,
});

export const SHOP = 'https://shop.test/p/C5';
export const MAKER = 'https://maker.test/C5';
export const BAD = 'https://reseller.test/C5';
export const RES = 'https://shop.test/p/R3';

/** Every field of C5 on one page, with the quotes the fixture page holds. */
export const c5Candidates = (url: string) => [
  { field: 'mpn', url, quote: 'CL21A106KAYNNNE' },
  { field: 'package', url, quote: 'Package / Case 0805 (2012 Metric)' },
  { field: 'capacitance', url, quote: 'Capacitance 10 µF' },
  { field: 'voltage', url, quote: 'Voltage - Rated 25V' },
  { field: 'tolerance', url, quote: 'Tolerance ±10%' },
  { field: 'dielectric', url, quote: 'Temperature Coefficient X5R' },
];
export const r3Candidates = [
  { field: 'resistance', url: RES, quote: 'Resistance 10 kOhms' },
  { field: 'tolerance', url: RES, quote: 'Tolerance ±1%' },
];
export const MISMATCH_PAGE = '<html><body><h1>CL21A106KAYNNNE</h1><p>Samsung Electro-Mechanics</p><table><tr><td>Rated Voltage</td><td>16V</td></tr></table></body></html>';

export class ScriptedFinder implements Finder {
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

export interface WebVerifyHarness {
  /** The temp repo of the current test. */
  readonly repo: string;
  /** Paths the server was asked for, in order; clear with `hits.length = 0`. */
  readonly hits: string[];
  serve(p: string, body: Buffer | string, status?: number, type?: string): void;
  writeManifest(parts: Obj[]): Promise<void>;
  recordText(): Promise<string>;
  record(): Promise<VerificationFile>;
  /** The web-evidence profile's dependencies, routed to the local server, with their own clock. */
  netFor(): NonNullable<VerifyOptions['net']>;
  run(finder: Finder | null, extra?: Partial<VerifyOptions>): ReturnType<typeof runPartsVerify>;
  /** An offline replay whose network would throw if touched. */
  replay(extra?: Partial<VerifyOptions>): ReturnType<typeof runPartsVerify>;
}

export function webVerifyHarness(): WebVerifyHarness {
  let server: Server;
  let base = '';
  let repo = '';
  const routes = new Map<string, (res: ServerResponse) => void>();
  const hits: string[] = [];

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
  beforeEach(async () => {
    routes.clear();
    hits.length = 0;
    repo = await mkdtemp(path.join(tmpdir(), 'ch-verify-'));
    await mkdir(path.join(repo, 'docs'));
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  const netFor = (clock = { t: RUN_AT }): NonNullable<VerifyOptions['net']> => ({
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
  });

  const h: WebVerifyHarness = {
    get repo() {
      return repo;
    },
    hits,
    serve: (p, body, status = 200, type = 'text/html; charset=utf-8') => routes.set(p, (res) => res.writeHead(status, { 'content-type': type }).end(body)),
    writeManifest: (parts) => writeFile(path.join(repo, 'docs', 'parts.intent.json'), `${flatJson({ version: 2, parts })}\n`),
    recordText: () => readFile(path.join(repo, 'docs', 'parts.verification.json'), 'utf8'),
    record: async () => parseRecordFile(await h.recordText()),
    netFor: () => netFor(),
    run: (finder, extra = {}) => {
      const clock = { t: RUN_AT };
      return runPartsVerify({ repoRoot: repo, web: true, finder, now: () => clock.t, secrets: () => [], net: netFor(clock), ...extra });
    },
    replay: (extra = {}) =>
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
      }),
  };
  return h;
}
