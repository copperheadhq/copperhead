/**
 * The one egress module (add-part-verification D13). Nothing else in the
 * codebase calls `fetch` or opens a socket for non-LLM traffic; a test proves
 * it, and another proves this module is unreachable from `check`, `export`, the
 * offline `parts` commands, `src/kicad/` and `src/memory/`.
 *
 * Every request names a profile. The rules every profile shares are enforced
 * here, in code a profile cannot configure, so a profile can only tighten them:
 * HTTPS only, the default port only, no user info, a host that resolves to a
 * loopback, private, link-local, unique-local (or otherwise non-public) address
 * refused, per-request and per-run timeouts, a streamed body cap that does not
 * trust `Content-Length`, retries only on network errors, 408, 429 and 5xx with
 * `Retry-After` honoured and the jitter RNG injected, and a URL that carries a
 * configured credential never sent.
 *
 * This file holds the `web-evidence` profile (D25), which fetches pages a
 * finder proposed, and the `research` profile (add-part-research-tools D11),
 * which fetches datasheet PDFs from allowlisted hosts. Both run through one
 * class with the shared rules; a profile only names its limits. The
 * `verification` profile for the supplier APIs (fixed hosts, redirects
 * refused, JSON only) lands with the sources.
 *
 * DNS rebinding between the check and the connect is a residual risk the
 * design accepts (D13): pinning the address would need `undici` as a dependency.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { secretValues } from '../util/redact.js';
import { withRetry } from '../util/retry.js';
import { TOOL_NAME, TOOL_VERSION } from '../util/version.js';

/** The honest user agent: copperhead names itself and never pretends to be a browser (D21 step 2). */
export const USER_AGENT = `${TOOL_NAME}/${TOOL_VERSION} (+https://github.com/copperheadhq/copperhead)`;

/** The `robots.txt` product token copperhead obeys rules for (RFC 9309 §2.2.1). */
export const ROBOTS_TOKEN = 'copperhead';

/** No profile may read more than this, whatever it asks for. */
const HARD_MAX_BYTES = 32 * 1024 * 1024;

/** Most characters a URL may have (D21 step 1). */
export const MAX_URL_LENGTH = 2048;

/** RFC 9309 §2.5: a crawler must parse at least the first 500 KiB of robots.txt. */
const ROBOTS_MAX_BYTES = 500 * 1024;

/** Why no response was obtained. Names follow the reason codes of D21 and D1. */
export type NetRefusal = 'url-refused' | 'robots-disallowed' | 'timeout' | 'too-large' | 'unreadable' | 'network' | 'quota';

/** A final HTTP response: 2xx or not (a 404 is stored too, so `not-found` is provable, D9). */
export interface NetResponse {
  kind: 'response';
  /** The URL asked for, fragment dropped. */
  url: string;
  /** The URL of the final response, after redirects. */
  finalUrl: string;
  /** Every URL a redirect pointed at, in order. */
  redirects: string[];
  status: number;
  /** Response headers, names lower-cased. */
  headers: Record<string, string>;
  /** The decoded entity body: fetch decompresses, so the encoding seen is recorded instead. */
  body: Uint8Array;
  contentEncoding?: string;
  /** Epoch ms, from the injected clock. */
  retrievedAt: number;
}

export interface NetRefused {
  kind: 'refused';
  url: string;
  reason: NetRefusal;
  /** Human-readable cause; never contains a credential (the URL is refused before it could). */
  detail: string;
  /** The final status when one was seen (a redirect loop, a 3xx past the hop limit). */
  status?: number;
}

export type NetOutcome = NetResponse | NetRefused;

/** Injectable dependencies, so tests run without real DNS, clocks or sockets. */
export interface NetDeps {
  /** The transport. Default: the global `fetch`. Tests point it at a local server. */
  transport?: (url: string, init: RequestInit) => Promise<Response>;
  /** Every address a host resolves to. Default: `dns.lookup` with `all: true`. */
  resolve?: (host: string) => Promise<string[]>;
  /** Epoch ms. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Uniform [0, 1); only spreads retry waits, never decides anything (D8). */
  rng?: () => number;
  /** The literal credential values a URL must never carry. Default: from the environment. */
  secrets?: () => readonly string[];
}

/** A host pattern: an exact host, or `*.example.com` for subdomains of example.com at a label boundary. */
export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase().replace(/\.$/, '');
  const h = host.toLowerCase().replace(/\.$/, '');
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    return h.length > base.length && h.endsWith('.' + base);
  }
  return h === p;
}

/** A built-in denylist entry: the host and its subdomains, under a path prefix. */
interface DenyEntry {
  host: string;
  pathPrefix: string;
  why: string;
}

/**
 * Hosts and paths whose terms or `robots.txt` forbid automated access (D21
 * step 1). JLCPCB's website API is the documented case (D2). The list only
 * grows; a host that should not be read goes here, never into a workaround.
 */
export const BUILTIN_DENYLIST: readonly DenyEntry[] = [
  { host: 'jlcpcb.com', pathPrefix: '/api', why: "jlcpcb.com's robots.txt disallows /api" },
];

function denied(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  for (const e of BUILTIN_DENYLIST) {
    const hostHit = host === e.host || host.endsWith('.' + e.host);
    if (hostHit && (url.pathname === e.pathPrefix || url.pathname.startsWith(e.pathPrefix.endsWith('/') ? e.pathPrefix : e.pathPrefix + '/'))) {
      return e.why;
    }
  }
  return null;
}

/** Whether an IP address is anything but a public unicast address. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return nonPublicV4(address);
  if (family === 6) return nonPublicV6(address);
  return true; // not an address at all: refuse rather than guess
}

function nonPublicV4(address: string): boolean {
  const o = address.split('.').map(Number) as [number, number, number, number];
  const [a, b, c] = o;
  return (
    a === 0 || // "this network"
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // documentation
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // documentation
    (a === 203 && b === 0 && c === 113) || // documentation
    a >= 224 // multicast, reserved, broadcast
  );
}

function expandV6(address: string): number[] | null {
  let addr = address.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  // An embedded IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const o = v4[1]!.split('.').map(Number);
    addr = addr.slice(0, -v4[1]!.length) + (((o[0]! << 8) | o[1]!) >>> 0).toString(16) + ':' + (((o[2]! << 8) | o[3]!) >>> 0).toString(16);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function nonPublicV6(address: string): boolean {
  const g = expandV6(address);
  if (!g) return true;
  const allZeroUntil = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (allZeroUntil(8)) return true; // ::
  if (allZeroUntil(7) && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): judge the IPv4 address.
  if (allZeroUntil(5) && (g[5] === 0xffff || g[5] === 0)) {
    return nonPublicV4(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  // NAT64 (64:ff9b::/96): judge the embedded IPv4 address.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return nonPublicV4(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  const first = g[0]!;
  return (
    (first & 0xfe00) === 0xfc00 || // unique-local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xffc0) === 0xfec0 || // deprecated site-local fec0::/10
    (first & 0xff00) === 0xff00 || // multicast
    (first === 0x2001 && g[1] === 0x0db8) || // documentation
    first === 0x0100 && g.slice(1, 4).every((x) => x === 0) // discard-only 100::/64
  );
}

async function defaultResolve(host: string): Promise<string[]> {
  const all = await lookup(host, { all: true, verbatim: true });
  return all.map((a) => a.address);
}

/** The `web-evidence` profile's settings (D25). Every number has a ceiling the profile cannot pass. */
export interface WebEvidenceOptions extends NetDeps {
  /** The profile's limits; default the `web-evidence` profile. */
  profile?: ProfileSpec;
  /** When set, only these hosts (exact or `*.example.com`) may be fetched (`verify.web.allowHosts`). */
  allowHosts?: readonly string[];
  /** Hosts never fetched, on top of the built-in denylist (`verify.web.denyHosts`). */
  denyHosts?: readonly string[];
  /** Most network requests in one run, robots.txt and redirect hops included (D25). */
  requestBudget?: number;
  /** Abort one request after this long. */
  requestTimeoutMs?: number;
  /** Abort everything still running after this long. */
  runTimeoutMs?: number;
  /** Retries per request on network errors, 408, 429 and 5xx. */
  retries?: number;
}

/** What a profile may fetch. The shared rules are not here: a profile cannot loosen them. */
export interface ProfileSpec {
  name: string;
  /** Body cap; never above the hard cap of every profile. */
  maxBytes: number;
  maxRedirects: number;
  perHostIntervalMs: number;
  accept: string;
  contentTypes: readonly string[];
  /** The config keys that name this profile's allowlist and denylist, for refusal messages. */
  allowKey: string;
  denyKey: string;
}

const WEB_EVIDENCE: ProfileSpec = {
  name: 'web-evidence',
  maxBytes: 10 * 1024 * 1024,
  maxRedirects: 3,
  perHostIntervalMs: 1000,
  accept: 'text/html, application/xhtml+xml, text/plain, application/pdf;q=0.9',
  contentTypes: ['text/html', 'application/xhtml+xml', 'text/plain', 'application/pdf'],
  allowKey: 'verify.web.allowHosts',
  denyKey: 'verify.web.denyHosts',
};

/**
 * Datasheet hosts the `research` profile may fetch when `research.allowHosts`
 * is not set: manufacturers and distributors that publish datasheet PDFs.
 * Subdomains only (`*.ti.com` matches `www.ti.com`, never `ti.com` or
 * `notti.com`), the matching rule of `hostMatches`.
 */
export const DEFAULT_DATASHEET_HOSTS: readonly string[] = [
  '*.ti.com', '*.st.com', '*.analog.com', '*.microchip.com', '*.nxp.com', '*.infineon.com', '*.onsemi.com',
  '*.renesas.com', '*.espressif.com', '*.nordicsemi.com', '*.silabs.com', '*.diodes.com', '*.vishay.com',
  '*.rohm.com', '*.murata.com', '*.tdk.com', '*.kemet.com', '*.yageo.com', '*.samsungsem.com', '*.littelfuse.com',
  '*.bourns.com', '*.molex.com', '*.te.com', '*.wurth-elektronik.com', '*.we-online.com', '*.lcsc.com',
  '*.szlcsc.com', '*.digikey.com', '*.mouser.com',
];

/** The `research` profile (add-part-research-tools D11): datasheet PDFs only, up to `maxPdfMB`. */
export function researchProfile(maxPdfMB = 10): ProfileSpec {
  return {
    name: 'research',
    maxBytes: Math.round(Math.min(Math.max(maxPdfMB, 0.001), 32) * 1024 * 1024),
    maxRedirects: 3,
    perHostIntervalMs: 1000,
    accept: 'application/pdf',
    contentTypes: ['application/pdf', 'application/octet-stream'],
    allowKey: 'research.allowHosts',
    denyKey: 'research.denyHosts',
  };
}

/** Thrown inside an attempt so withRetry sees the status and the headers (for Retry-After). */
class RetryableStatus extends Error {
  constructor(
    readonly status: number,
    readonly headers: Headers,
    readonly response: Response,
  ) {
    super(`HTTP ${status}`);
  }
}

class Refusal extends Error {
  constructor(
    readonly reason: NetRefusal,
    readonly detail: string,
    readonly status?: number,
  ) {
    super(detail);
  }
}

function isRetryable(err: unknown): boolean {
  if (err instanceof RetryableStatus) return true;
  if (err instanceof Refusal) return false;
  // A transport failure (DNS, reset, TLS) is retryable; our own timeouts are not.
  return !(err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'));
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * One run of fetches under the `web-evidence` profile: it owns the request
 * budget, the run deadline, the per-host queues and the robots.txt cache, so a
 * run's limits hold across every page the checker asks for.
 */
export class WebEvidenceRun {
  private readonly transport: NonNullable<NetDeps['transport']>;
  private readonly resolve: NonNullable<NetDeps['resolve']>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly rng: () => number;
  private readonly secrets: () => readonly string[];
  private readonly allowHosts?: readonly string[];
  private readonly denyHosts: readonly string[];
  private readonly requestBudget: number;
  private readonly requestTimeoutMs: number;
  private readonly retries: number;
  private readonly runController = new AbortController();
  private readonly runTimer: ReturnType<typeof setTimeout> | undefined;
  private requestsMade = 0;
  private readonly hostQueue = new Map<string, Promise<void>>();
  private readonly lastStart = new Map<string, number>();
  private readonly robotsCache = new Map<string, Promise<RobotsRules>>();
  private readonly profile: ProfileSpec;

  constructor(opts: WebEvidenceOptions = {}) {
    this.profile = opts.profile ?? WEB_EVIDENCE;
    this.transport = opts.transport ?? ((url, init) => fetch(url, init));
    this.resolve = opts.resolve ?? defaultResolve;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.rng = opts.rng ?? Math.random;
    this.secrets = opts.secrets ?? (() => secretValues());
    this.allowHosts = opts.allowHosts?.length ? opts.allowHosts : undefined;
    this.denyHosts = opts.denyHosts ?? [];
    this.requestBudget = opts.requestBudget ?? 200;
    this.requestTimeoutMs = Math.min(opts.requestTimeoutMs ?? 20_000, 60_000);
    this.retries = Math.min(opts.retries ?? 2, 3);
    const runTimeoutMs = opts.runTimeoutMs ?? 15 * 60_000;
    this.runTimer = setTimeout(() => this.runController.abort(new DOMException('run timeout', 'TimeoutError')), runTimeoutMs);
    this.runTimer.unref?.();
  }

  /** How many network requests this run has made, robots.txt, redirects and retries included. */
  get requests(): number {
    return this.requestsMade;
  }

  /** Stop the run timer; later calls are refused as timed out. */
  close(): void {
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runController.abort(new DOMException('run closed', 'AbortError'));
  }

  /**
   * Check a URL against every rule that does not need the network: HTTPS, the
   * default port, no user info, length, a configured credential, the denylists
   * and the allowlist. Returns the normalized URL (fragment dropped) or why not.
   */
  checkUrl(raw: string): { ok: true; url: URL } | { ok: false; detail: string } {
    if (raw.length > MAX_URL_LENGTH) return { ok: false, detail: `URL longer than ${MAX_URL_LENGTH} characters` };
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, detail: 'not a URL' };
    }
    if (url.protocol !== 'https:') return { ok: false, detail: `only https is fetched, not ${url.protocol.replace(':', '')}` };
    if (url.username || url.password) return { ok: false, detail: 'a URL with a user name or password is not fetched' };
    if (url.port && url.port !== '443') return { ok: false, detail: `only the default https port is fetched, not ${url.port}` };
    url.hash = '';
    const href = url.href;
    for (const value of this.secrets()) {
      if (raw.includes(value) || href.includes(value) || href.includes(encodeURIComponent(value))) {
        return { ok: false, detail: 'the URL carries the value of a configured credential, so it is never sent' };
      }
    }
    const why = denied(url);
    if (why) return { ok: false, detail: `denied: ${why}` };
    if (this.denyHosts.some((p) => hostMatches(p, url.hostname))) return { ok: false, detail: `denied by ${this.profile.denyKey}: ${url.hostname}` };
    if (this.allowHosts && !this.allowHosts.some((p) => hostMatches(p, url.hostname))) {
      return { ok: false, detail: `${url.hostname} is not in ${this.profile.allowKey}` };
    }
    return { ok: true, url };
  }

  /**
   * Fetch one page under the profile. Never throws for a network or HTTP
   * problem: it returns a final response (2xx or not) or the reason there is
   * none, which the checker turns into a fact or an `unknown`.
   */
  async get(raw: string): Promise<NetOutcome> {
    const first = this.checkUrl(raw);
    if (!first.ok) return { kind: 'refused', url: raw, reason: 'url-refused', detail: first.detail };
    const asked = first.url.href;
    if (this.runController.signal.aborted) return { kind: 'refused', url: asked, reason: 'timeout', detail: 'the run timed out or was closed' };
    const redirects: string[] = [];
    let current = first.url;
    try {
      for (let hop = 0; ; hop++) {
        await this.assertPublic(current);
        if (!(await this.robotsAllow(current))) {
          throw new Refusal('robots-disallowed', `${current.hostname}'s robots.txt disallows ${current.pathname} for ${ROBOTS_TOKEN}`);
        }
        const res = await this.request(current, this.profile.maxBytes);
        if (res.status >= 300 && res.status < 400 && res.headers.get('location') !== null) {
          await res.body?.cancel().catch(() => undefined);
          if (hop >= this.profile.maxRedirects) {
            throw new Refusal('url-refused', `more than ${this.profile.maxRedirects} redirects`, res.status);
          }
          const next = this.checkUrl(new URL(res.headers.get('location')!, current).href);
          if (!next.ok) throw new Refusal('url-refused', `redirect refused: ${next.detail}`, res.status);
          redirects.push(next.url.href);
          current = next.url;
          continue;
        }
        const ok = res.status >= 200 && res.status < 300;
        const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        if (ok && !(this.profile.contentTypes).includes(contentType)) {
          await res.body?.cancel().catch(() => undefined);
          throw new Refusal('unreadable', `content type ${contentType || '(none)'} is not one the ${this.profile.name} profile reads (${this.profile.contentTypes.join(', ')})`, res.status);
        }
        const body = await this.readCapped(res, this.profile.maxBytes);
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const encoding = res.headers.get('content-encoding') ?? undefined;
        return {
          kind: 'response',
          url: asked,
          finalUrl: current.href,
          redirects,
          status: res.status,
          headers,
          body,
          ...(encoding ? { contentEncoding: encoding } : {}),
          retrievedAt: this.now(),
        };
      }
    } catch (err) {
      return this.refusedFrom(asked, err);
    }
  }

  private refusedFrom(url: string, err: unknown): NetRefused {
    if (err instanceof Refusal) return { kind: 'refused', url, reason: err.reason, detail: err.detail, ...(err.status !== undefined ? { status: err.status } : {}) };
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return { kind: 'refused', url, reason: 'timeout', detail: 'timed out' };
    return { kind: 'refused', url, reason: 'network', detail: err instanceof Error ? err.message : String(err) };
  }

  /** Every address the host resolves to must be public; an IP literal is judged as is. */
  private async assertPublic(url: URL): Promise<void> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: string[];
    if (isIP(host)) addresses = [host];
    else {
      try {
        addresses = await this.resolve(host);
      } catch (err) {
        throw new Refusal('network', `cannot resolve ${host}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!addresses.length) throw new Refusal('network', `${host} resolves to no address`);
    const bad = addresses.find(isNonPublicAddress);
    if (bad) throw new Refusal('url-refused', `${host} resolves to the non-public address ${bad}`);
  }

  /** Wait for this host's turn: one request at a time, one start a second. */
  private async hostTurn<T>(host: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.hostQueue.get(host) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.hostQueue.set(host, prev.then(() => mine));
    await prev;
    try {
      const last = this.lastStart.get(host);
      if (last !== undefined) {
        const wait = last + this.profile.perHostIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
      }
      this.lastStart.set(host, this.now());
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * One request with the shared retry rules. Returns the final response; a
   * retryable status that never cleared is returned as the final response, so
   * it is recorded like any other.
   */
  private async request(url: URL, maxBytes: number): Promise<Response> {
    const attempt = () =>
      this.hostTurn(url.hostname, async () => {
        if (this.runController.signal.aborted) throw new Refusal('timeout', 'the run timed out');
        if (this.requestsMade >= this.requestBudget) throw new Refusal('quota', `the run's budget of ${this.requestBudget} requests is spent`);
        this.requestsMade++;
        const signal = anySignal([this.runController.signal, AbortSignal.timeout(this.requestTimeoutMs)]);
        const res = await this.transport(url.href, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          headers: { 'user-agent': USER_AGENT, accept: this.profile.accept },
          signal,
        });
        const declared = Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > Math.min(maxBytes, HARD_MAX_BYTES)) {
          await res.body?.cancel().catch(() => undefined);
          throw new Refusal('too-large', `the body is declared as ${declared} bytes, over the ${maxBytes}-byte cap`);
        }
        if (retryableStatus(res.status)) throw new RetryableStatus(res.status, res.headers, res);
        return res;
      });
    try {
      return await withRetry(attempt, {
        retries: this.retries,
        baseMs: 500,
        isRetryable,
        sleep: (ms) => this.sleep(ms + Math.floor(this.rng() * ms * 0.25)),
      });
    } catch (err) {
      if (err instanceof RetryableStatus) return err.response;
      throw err;
    }
  }

  /** Read the body with a running byte count; `Content-Length` is never trusted. */
  private async readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
    const cap = Math.min(maxBytes, HARD_MAX_BYTES);
    if (!res.body) return new Uint8Array();
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        throw new Refusal('too-large', `the body passed the ${cap}-byte cap`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  /** Whether robots.txt lets copperhead fetch this URL; fetched once per origin per run. */
  private async robotsAllow(url: URL): Promise<boolean> {
    const origin = url.origin;
    let rules = this.robotsCache.get(origin);
    if (!rules) {
      rules = this.fetchRobots(url);
      this.robotsCache.set(origin, rules);
    }
    return (await rules).allows(url.pathname + url.search);
  }

  /**
   * RFC 9309 §2.3.1: a 2xx is parsed; a 4xx means no rules (allow all); a 5xx
   * or an unreachable host means disallow all. A 429 is treated as a 5xx: a
   * site asking us to slow down has not said we may read it. Redirects are
   * followed under the same hop limit, each hop checked again.
   */
  private async fetchRobots(url: URL): Promise<RobotsRules> {
    let current = new URL('/robots.txt', url);
    try {
      for (let hop = 0; ; hop++) {
        await this.assertPublic(current);
        // The declared-length cap is the page cap: a robots.txt past 500 KiB is truncated, not refused.
        const res = await this.request(current, this.profile.maxBytes);
        if (res.status >= 300 && res.status < 400 && res.headers.get('location') !== null) {
          await res.body?.cancel().catch(() => undefined);
          if (hop >= this.profile.maxRedirects) return RobotsRules.allowAll(); // RFC 9309: too many redirects is "unavailable"
          const next = this.checkUrl(new URL(res.headers.get('location')!, current).href);
          if (!next.ok) return RobotsRules.disallowAll();
          current = next.url;
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          await res.body?.cancel().catch(() => undefined);
          return RobotsRules.disallowAll();
        }
        if (res.status >= 400) {
          await res.body?.cancel().catch(() => undefined);
          return RobotsRules.allowAll();
        }
        const body = await this.readRobotsBody(res);
        return RobotsRules.parse(new TextDecoder().decode(body), ROBOTS_TOKEN);
      }
    } catch (err) {
      if (err instanceof Refusal && err.reason === 'quota') throw err;
      return RobotsRules.disallowAll();
    }
  }

  /** RFC 9309 §2.5: parse at least 500 KiB; anything past that is ignored, not an error. */
  private async readRobotsBody(res: Response): Promise<Uint8Array> {
    if (!res.body) return new Uint8Array();
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = ROBOTS_MAX_BYTES - total;
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
      total += Math.min(value.byteLength, room);
      if (total >= ROBOTS_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }
}

/** Abort when any of the signals aborts (AbortSignal.any is not in every Node 20). */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

interface RobotsRule {
  allow: boolean;
  path: string;
  re: RegExp;
}

/**
 * The rules of one robots.txt group (RFC 9309): the group for our product
 * token if one exists, else the `*` group; groups naming the same agent merge.
 * The longest matching rule wins, and `allow` wins a tie. `*` matches any run
 * of characters and a trailing `$` anchors the end.
 */
export class RobotsRules {
  private constructor(private readonly rules: RobotsRule[] | 'all' | 'none') {}

  static allowAll(): RobotsRules {
    return new RobotsRules('all');
  }

  static disallowAll(): RobotsRules {
    return new RobotsRules('none');
  }

  static parse(text: string, token: string): RobotsRules {
    const want = token.toLowerCase();
    const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
    let current: { agents: string[]; rules: RobotsRule[] } | null = null;
    let lastWasAgent = false;
    for (const rawLine of text.split(/\r\n|\r|\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const value = m[2]!.trim();
      if (key === 'user-agent') {
        if (!current || !lastWasAgent) {
          current = { agents: [], rules: [] };
          groups.push(current);
        }
        current.agents.push(value.toLowerCase());
        lastWasAgent = true;
        continue;
      }
      lastWasAgent = false;
      if (!current || (key !== 'allow' && key !== 'disallow')) continue;
      if (key === 'disallow' && value === '') continue; // "Disallow:" with no path allows everything
      current.rules.push({ allow: key === 'allow', path: value, re: robotsPattern(value) });
    }
    const mine = groups.filter((g) => g.agents.some((a) => a === want || a.split('/')[0] === want));
    const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
    return new RobotsRules(chosen.flatMap((g) => g.rules));
  }

  allows(pathAndQuery: string): boolean {
    if (this.rules === 'all') return true;
    if (this.rules === 'none') return false;
    const target = normalizeRobotsPath(pathAndQuery || '/');
    let best: RobotsRule | null = null;
    for (const r of this.rules) {
      if (!r.re.test(target)) continue;
      if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow && !best.allow)) best = r;
    }
    return best ? best.allow : true;
  }
}

/** Percent-encode what a path would carry encoded, so `/a b` and `/a%20b` compare equal (RFC 9309 §2.2.2). */
function normalizeRobotsPath(p: string): string {
  return p.replace(/%[0-9a-fA-F]{2}/g, (m) => m.toUpperCase()).replace(/[^\x21-\x7e]/g, (c) => encodeURIComponent(c));
}

function robotsPattern(path: string): RegExp {
  const anchored = path.endsWith('$');
  const body = normalizeRobotsPath(anchored ? path.slice(0, -1) : path)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp('^' + body + (anchored ? '$' : ''));
}
