/**
 * The `web-evidence` profile and the rules every profile shares
 * (add-part-verification D13, D21 steps 1 to 3, D25; safety-rails "One egress
 * module with profiles" and "The web-evidence profile").
 *
 * The guards run on the real https URL; only the transport is pointed at a
 * local http server (https://<host>/<path> → http://127.0.0.1:<port>/<host>/<path>),
 * so redirects, streaming, headers and status codes are real.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hostMatches, isNonPublicAddress, RobotsRules, USER_AGENT, WebEvidenceRun, type WebEvidenceOptions } from '../src/research/net.js';

type Handler = (req: IncomingMessage, res: ServerResponse, path: string) => void;

interface Seen {
  host: string;
  path: string;
  headers: IncomingMessage['headers'];
  rawHeaders: string[];
}

let server: Server;
let base: string;
const routes = new Map<string, Handler>();
let seen: Seen[] = [];
let inFlight = new Map<string, number>();
let maxInFlight = new Map<string, number>();

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const [, host, ...rest] = url.pathname.split('/');
    const path = '/' + rest.join('/') + url.search;
    seen.push({ host: host!, path, headers: req.headers, rawHeaders: req.rawHeaders });
    const n = (inFlight.get(host!) ?? 0) + 1;
    inFlight.set(host!, n);
    maxInFlight.set(host!, Math.max(maxInFlight.get(host!) ?? 0, n));
    res.on('close', () => inFlight.set(host!, (inFlight.get(host!) ?? 1) - 1));
    const route = routes.get(`${host}${url.pathname.slice(host!.length + 1)}`) ?? routes.get(`${host}/*`);
    if (route) return route(req, res, path);
    if (path === '/robots.txt') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<p>page ${host}${path}</p>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  routes.clear();
  seen = [];
  inFlight = new Map();
  maxInFlight = new Map();
});

/** Hosts resolve to a public documentation-free address unless listed here. */
const DNS: Record<string, string[]> = {
  'internal.test': ['192.168.1.1'],
  'mixed.test': ['93.184.216.34', '10.0.0.5'],
  'ten.test': ['10.0.0.5'],
};

function run(opts: WebEvidenceOptions = {}): { net: WebEvidenceRun; clock: { t: number } } {
  const clock = { t: Date.parse('2026-12-17T10:00:00Z') };
  const net = new WebEvidenceRun({
    transport: (url, init) => {
      const u = new URL(url);
      return fetch(`${base}/${u.hostname}${u.pathname}${u.search}`, init);
    },
    resolve: async (host) => DNS[host] ?? ['93.184.216.34'],
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    rng: () => 0,
    secrets: () => [],
    ...opts,
  });
  return { net, clock };
}

const pages = (host: string) => seen.filter((s) => s.host === host && s.path !== '/robots.txt');

describe('URL policy (D21 step 1)', () => {
  it.each([
    ['http://parts.test/a', 'only https'],
    ['https://parts.test:8443/a', 'default https port'],
    ['https://user:pw@parts.test/a', 'user name or password'],
    ['ftp://parts.test/a', 'only https'],
    ['not a url', 'not a URL'],
    [`https://parts.test/${'a'.repeat(2100)}`, 'longer than 2048'],
  ])('refuses %s before any request', async (url, why) => {
    const { net } = run();
    const out = await net.get(url);
    expect(out).toMatchObject({ kind: 'refused', reason: 'url-refused' });
    expect(out.kind === 'refused' && out.detail).toContain(why);
    expect(seen).toHaveLength(0);
  });

  it('drops the fragment', async () => {
    const { net } = run();
    const out = await net.get('https://parts.test/a?x=1#section');
    expect(out).toMatchObject({ kind: 'response', url: 'https://parts.test/a?x=1', status: 200 });
    expect(pages('parts.test')[0]!.path).toBe('/a?x=1');
  });

  it('never sends a URL that carries a configured credential, raw or percent-encoded', async () => {
    const { net } = run({ secrets: () => ['s3cr3t/value+1'] });
    for (const url of ['https://parts.test/a?k=s3cr3t/value+1', `https://parts.test/a?k=${encodeURIComponent('s3cr3t/value+1')}`]) {
      const out = await net.get(url);
      expect(out).toMatchObject({ kind: 'refused', reason: 'url-refused' });
    }
    expect(seen).toHaveLength(0);
  });

  it('denies jlcpcb.com/api and its subdomains, but not other jlcpcb.com paths', async () => {
    const { net } = run();
    expect(await net.get('https://jlcpcb.com/api/x')).toMatchObject({ reason: 'url-refused' });
    expect(await net.get('https://www.jlcpcb.com/api')).toMatchObject({ reason: 'url-refused' });
    expect(await net.get('https://jlcpcb.com/apiary')).toMatchObject({ kind: 'response' });
    expect(seen.some((s) => s.path.startsWith('/api/') || s.path === '/api')).toBe(false);
  });

  it('applies denyHosts and allowHosts with label-boundary wildcards', async () => {
    const { net } = run({ allowHosts: ['*.example.com', 'datasheet.test'], denyHosts: ['bad.example.com'] });
    expect(await net.get('https://www.example.com/a')).toMatchObject({ kind: 'response' });
    expect(await net.get('https://datasheet.test/a')).toMatchObject({ kind: 'response' });
    expect(await net.get('https://example.com/a')).toMatchObject({ reason: 'url-refused' });
    expect(await net.get('https://badexample.com/a')).toMatchObject({ reason: 'url-refused' });
    expect(await net.get('https://bad.example.com/a')).toMatchObject({ reason: 'url-refused' });
  });

  it('hostMatches follows the research allowHosts rule', () => {
    expect(hostMatches('*.example.com', 'a.b.example.com')).toBe(true);
    expect(hostMatches('*.example.com', 'example.com')).toBe(false);
    expect(hostMatches('*.example.com', 'badexample.com')).toBe(false);
    expect(hostMatches('Example.COM', 'example.com.')).toBe(true);
  });
});

describe('private addresses (shared rule)', () => {
  it('refuses a host resolving to 10.0.0.5 before connecting', async () => {
    const { net } = run();
    const out = await net.get('https://ten.test/a');
    expect(out).toMatchObject({ kind: 'refused', reason: 'url-refused' });
    expect(out.kind === 'refused' && out.detail).toContain('10.0.0.5');
    expect(seen).toHaveLength(0);
  });

  it('refuses when any one of several addresses is non-public', async () => {
    const { net } = run();
    expect(await net.get('https://mixed.test/a')).toMatchObject({ reason: 'url-refused' });
    expect(seen).toHaveLength(0);
  });

  it.each(['https://127.0.0.1/', 'https://[::1]/', 'https://[::ffff:10.0.0.1]/', 'https://169.254.169.254/latest/meta-data'])(
    'refuses the IP literal %s',
    async (url) => {
      const { net } = run();
      expect(await net.get(url)).toMatchObject({ reason: 'url-refused' });
      expect(seen).toHaveLength(0);
    },
  );

  it.each([
    ['127.0.0.1', true], ['10.1.2.3', true], ['172.16.0.1', true], ['172.31.255.255', true], ['192.168.0.1', true],
    ['169.254.1.1', true], ['100.64.0.1', true], ['0.0.0.0', true], ['224.0.0.1', true], ['255.255.255.255', true],
    ['::1', true], ['::', true], ['fe80::1', true], ['fc00::1', true], ['fd12:3456::1', true], ['ff02::1', true],
    ['::ffff:192.168.1.1', true], ['::ffff:c0a8:0101', true], ['64:ff9b::10.0.0.1', true], ['2001:db8::1', true],
    ['fe80::1%eth0', true], ['nonsense', true],
    ['93.184.216.34', false], ['8.8.8.8', false], ['172.32.0.1', false], ['100.128.0.1', false],
    ['2606:4700:4700::1111', false], ['::ffff:8.8.8.8', false], ['64:ff9b::8.8.8.8', false],
  ])('isNonPublicAddress(%s) is %s', (addr, expected) => {
    expect(isNonPublicAddress(addr)).toBe(expected);
  });
});

describe('what is sent', () => {
  it('sends GET with the honest user agent and no cookie, authorization or credential', async () => {
    const secret = 'dk-client-id-0123456789';
    const { net } = run({ secrets: () => [secret] });
    const before = { ...process.env };
    process.env.DIGIKEY_CLIENT_ID = secret;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-0123456789abcdef';
    try {
      await net.get('https://parts.test/a');
    } finally {
      process.env = before;
    }
    const req = pages('parts.test')[0]!;
    expect(req.headers['user-agent']).toBe(USER_AGENT);
    expect(USER_AGENT).toMatch(/^copperhead\/\d+\.\d+\.\d+ /);
    expect(req.headers.cookie).toBeUndefined();
    expect(req.headers.authorization).toBeUndefined();
    const all = seen.map((s) => s.rawHeaders.join('\n')).join('\n');
    expect(all).not.toContain(secret);
    expect(all).not.toContain('sk-ant-test');
  });
});

describe('redirects (D25)', () => {
  it('follows a redirect and checks the new hop again', async () => {
    routes.set('parts.test/a', (_q, res) => res.writeHead(301, { location: '/b' }).end());
    const { net } = run();
    const out = await net.get('https://parts.test/a');
    expect(out).toMatchObject({ kind: 'response', status: 200, finalUrl: 'https://parts.test/b', redirects: ['https://parts.test/b'] });
  });

  it('does not follow a redirect to http://192.168.1.1/ (spec scenario)', async () => {
    routes.set('parts.test/a', (_q, res) => res.writeHead(302, { location: 'http://192.168.1.1/' }).end());
    const { net } = run();
    const out = await net.get('https://parts.test/a');
    expect(out).toMatchObject({ kind: 'refused', reason: 'url-refused', status: 302 });
    expect(seen.every((s) => s.host === 'parts.test')).toBe(true);
  });

  it('does not follow a redirect to an https host that resolves privately', async () => {
    routes.set('parts.test/a', (_q, res) => res.writeHead(302, { location: 'https://internal.test/admin' }).end());
    const { net } = run();
    expect(await net.get('https://parts.test/a')).toMatchObject({ reason: 'url-refused' });
    expect(seen.some((s) => s.host === 'internal.test')).toBe(false);
  });

  it('follows 3 redirects and refuses the 4th', async () => {
    for (const [from, to] of [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e']]) {
      routes.set(`parts.test/${from}`, (_q, res) => res.writeHead(302, { location: `/${to}` }).end());
    }
    const { net } = run();
    expect(await net.get('https://parts.test/b')).toMatchObject({ kind: 'response', finalUrl: 'https://parts.test/e' });
    const out = await net.get('https://parts.test/a');
    expect(out).toMatchObject({ kind: 'refused', reason: 'url-refused', status: 302 });
    expect(out.kind === 'refused' && out.detail).toContain('more than 3 redirects');
  });

  it("obeys the redirect target's robots.txt", async () => {
    routes.set('parts.test/a', (_q, res) => res.writeHead(302, { location: 'https://shop.test/p' }).end());
    routes.set('shop.test/robots.txt', (_q, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nDisallow: /p\n'));
    const { net } = run();
    expect(await net.get('https://parts.test/a')).toMatchObject({ reason: 'robots-disallowed' });
    expect(pages('shop.test')).toHaveLength(0);
  });
});

describe('robots.txt (D21 step 2, RFC 9309)', () => {
  const robots = (host: string, status: number, body = '') =>
    routes.set(`${host}/robots.txt`, (_q, res) => res.writeHead(status, { 'content-type': 'text/plain' }).end(body));

  it('disallows a path for copperhead and never fetches it', async () => {
    robots('parts.test', 200, 'User-agent: copperhead\nDisallow: /private\n');
    const { net } = run();
    expect(await net.get('https://parts.test/private/x')).toMatchObject({ reason: 'robots-disallowed' });
    expect(await net.get('https://parts.test/public')).toMatchObject({ kind: 'response' });
    expect(pages('parts.test').map((s) => s.path)).toEqual(['/public']);
  });

  it('fetches robots.txt once per host per run', async () => {
    robots('parts.test', 200, 'User-agent: *\nAllow: /\n');
    const { net } = run();
    await net.get('https://parts.test/a');
    await net.get('https://parts.test/b');
    expect(seen.filter((s) => s.path === '/robots.txt')).toHaveLength(1);
  });

  it.each([
    [404, true],
    [403, true],
    [500, false],
    [503, false],
    [429, false],
  ])('a robots.txt status of %i allows the page: %s', async (status, allowed) => {
    robots('parts.test', status);
    const { net } = run({ retries: 0 });
    const out = await net.get('https://parts.test/a');
    expect(out.kind === 'response').toBe(allowed);
    if (!allowed) expect(out).toMatchObject({ reason: 'robots-disallowed' });
  });

  it('an unreachable robots.txt disallows the page', async () => {
    const { net } = run({
      retries: 0,
      transport: async (url) => {
        if (url.endsWith('/robots.txt')) throw new TypeError('fetch failed');
        throw new Error('the page must not be fetched');
      },
    });
    expect(await net.get('https://parts.test/a')).toMatchObject({ reason: 'robots-disallowed' });
  });

  it('copperhead group beats *, longest rule wins, allow wins a tie, * and $ work', () => {
    const r = RobotsRules.parse(
      [
        'User-agent: *',
        'Disallow: /',
        '',
        'User-agent: other',
        'User-agent: copperhead',
        'Disallow: /shop/',
        'Allow: /shop/datasheets/',
        'Disallow: /*.json$',
        'Disallow: /tie',
        'Allow: /tie',
        'Disallow:',
      ].join('\n'),
      'copperhead',
    );
    expect(r.allows('/')).toBe(true);
    expect(r.allows('/shop/x')).toBe(false);
    expect(r.allows('/shop/datasheets/a.pdf')).toBe(true);
    expect(r.allows('/api/v1.json')).toBe(false);
    expect(r.allows('/api/v1.json?x=1')).toBe(true);
    expect(r.allows('/tie')).toBe(true);
    const star = RobotsRules.parse('User-agent: *\nDisallow: /search\n# comment\nUser-agent: googlebot\nDisallow: /\n', 'copperhead');
    expect(star.allows('/search?q=1')).toBe(false);
    expect(star.allows('/part')).toBe(true);
  });
});

describe('content and size', () => {
  it('reads HTML, XHTML, plain text and PDF; refuses other 2xx types as unreadable', async () => {
    const types: Record<string, string> = { a: 'text/html; charset=utf-8', b: 'application/xhtml+xml', c: 'text/plain', d: 'application/pdf', e: 'application/json', f: '' };
    for (const [p, t] of Object.entries(types)) {
      routes.set(`parts.test/${p}`, (_q, res) => res.writeHead(200, t ? { 'content-type': t } : {}).end('x'));
    }
    const { net } = run();
    for (const p of ['a', 'b', 'c', 'd']) expect(await net.get(`https://parts.test/${p}`)).toMatchObject({ kind: 'response', status: 200 });
    for (const p of ['e', 'f']) expect(await net.get(`https://parts.test/${p}`)).toMatchObject({ kind: 'refused', reason: 'unreadable' });
  });

  it('returns a 404 as a final response with its body, so not-found can be stored', async () => {
    routes.set('parts.test/gone', (_q, res) => res.writeHead(404, { 'content-type': 'text/html' }).end('no such part'));
    const { net } = run();
    const out = await net.get('https://parts.test/gone');
    expect(out).toMatchObject({ kind: 'response', status: 404 });
    expect(out.kind === 'response' && new TextDecoder().decode(out.body)).toBe('no such part');
  });

  it('aborts a declared body over 10 MiB', async () => {
    routes.set('parts.test/big', (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(11 * 1024 * 1024) });
      res.end();
    });
    const { net } = run();
    expect(await net.get('https://parts.test/big')).toMatchObject({ reason: 'too-large' });
  });

  it('aborts an undeclared (chunked) body once it passes 10 MiB: Content-Length is not trusted', async () => {
    routes.set('parts.test/stream', (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      const chunk = Buffer.alloc(1024 * 1024, 120);
      let sent = 0;
      const pump = () => {
        while (sent < 12) {
          sent++;
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        res.end();
      };
      res.on('error', () => undefined);
      pump();
    });
    const { net } = run();
    expect(await net.get('https://parts.test/stream')).toMatchObject({ reason: 'too-large' });
  });

  it('records the decoded body and the Content-Encoding seen', async () => {
    const { gzipSync } = await import('node:zlib');
    routes.set('parts.test/gz', (_q, res) => res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync('<p>hello</p>')));
    const { net } = run();
    const out = await net.get('https://parts.test/gz');
    expect(out.kind === 'response' && new TextDecoder().decode(out.body)).toBe('<p>hello</p>');
    expect(out).toMatchObject({ contentEncoding: 'gzip' });
  });
});

describe('retries (shared rule)', () => {
  it('retries a 503 and succeeds', async () => {
    let n = 0;
    routes.set('parts.test/flaky', (_q, res) => (++n < 2 ? res.writeHead(503).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('ok')));
    const { net } = run();
    expect(await net.get('https://parts.test/flaky')).toMatchObject({ kind: 'response', status: 200 });
    expect(pages('parts.test')).toHaveLength(2);
  });

  it('honours Retry-After on a 429', async () => {
    let n = 0;
    routes.set('parts.test/slow', (_q, res) => (++n < 2 ? res.writeHead(429, { 'retry-after': '5' }).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('ok')));
    const { net, clock } = run();
    const t0 = clock.t;
    expect(await net.get('https://parts.test/slow')).toMatchObject({ status: 200 });
    expect(clock.t - t0).toBeGreaterThanOrEqual(5000);
  });

  it('returns the last 503 as the final response when retries run out', async () => {
    routes.set('parts.test/down', (_q, res) => res.writeHead(503, { 'content-type': 'text/html' }).end('down'));
    const { net } = run({ retries: 2 });
    expect(await net.get('https://parts.test/down')).toMatchObject({ kind: 'response', status: 503 });
    expect(pages('parts.test')).toHaveLength(3);
  });

  it.each([403, 404, 410])('never retries a %i (and never with another user agent)', async (status) => {
    routes.set('parts.test/no', (_q, res) => res.writeHead(status, { 'content-type': 'text/html' }).end());
    const { net } = run();
    expect(await net.get('https://parts.test/no')).toMatchObject({ kind: 'response', status });
    expect(pages('parts.test')).toHaveLength(1);
  });

  it('a retried success returns the same bytes as an immediate one', async () => {
    let n = 0;
    routes.set('parts.test/r', (_q, res) => (++n === 1 ? res.writeHead(503).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('same')));
    routes.set('parts.test/i', (_q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('same'));
    const { net } = run();
    const a = await net.get('https://parts.test/r');
    const b = await net.get('https://parts.test/i');
    expect(a.kind === 'response' && b.kind === 'response' && Buffer.compare(a.body, b.body)).toBe(0);
  });
});

describe('timeouts, pacing and budget', () => {
  it('times out a request that never answers', async () => {
    routes.set('parts.test/hang', () => undefined);
    const { net } = run({ requestTimeoutMs: 150 });
    expect(await net.get('https://parts.test/hang')).toMatchObject({ kind: 'refused', reason: 'timeout' });
  });

  it('refuses everything after the run is closed or timed out', async () => {
    const { net } = run();
    net.close();
    expect(await net.get('https://parts.test/a')).toMatchObject({ kind: 'refused', reason: 'timeout' });
    expect(seen).toHaveLength(0);
  });

  it('waits one second between requests to one host and never overlaps them', async () => {
    const starts: number[] = [];
    const { net, clock } = run();
    routes.set('parts.test/*', (_q, res) => {
      starts.push(clock.t);
      setTimeout(() => res.writeHead(200, { 'content-type': 'text/html' }).end('x'), 20);
    });
    await Promise.all(['a', 'b', 'c'].map((p) => net.get(`https://parts.test/${p}`)));
    expect(starts).toHaveLength(4); // robots.txt and three pages: robots.txt is paced like any request
    expect(maxInFlight.get('parts.test')).toBe(1);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1000);
  });

  it('stops at the request budget with reason quota, robots.txt included', async () => {
    const { net } = run({ requestBudget: 2 });
    expect(await net.get('https://parts.test/a')).toMatchObject({ kind: 'response' });
    expect(await net.get('https://parts.test/b')).toMatchObject({ kind: 'refused', reason: 'quota' });
    expect(net.requests).toBe(2);
  });
});
