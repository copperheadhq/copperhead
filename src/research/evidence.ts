/**
 * The local evidence store (add-part-verification D9): every final response,
 * 2xx or not, stored byte-for-byte as decoded, named by the SHA-256 of those
 * bytes, never modified, never committed. `.copperhead/evidence/` is in the
 * generated `.gitignore`.
 *
 *   .copperhead/evidence/objects/sha256/<2 hex>/<64 hex>   the bytes
 *   .copperhead/evidence/index.jsonl                       one line per response
 *
 * Why local only: the supplier terms forbid or do not license redistribution
 * (D9), and a fetched page belongs to its site. The committed record carries
 * hashes, locators and, where allowed, short values and quotes (D10, D23).
 *
 * Nothing secret is ever written: every object and index line passes the
 * fail-closed scan of D14 first. Evidence cannot be redacted (its hash would
 * break), only refused.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertNoSecret, secretValues } from '../util/redact.js';
import { TOOL_NAME, TOOL_VERSION } from '../util/version.js';

export const EVIDENCE_DIR = path.join('.copperhead', 'evidence');

/** Response headers kept in the index (D9); everything else is dropped. */
const KEPT_HEADERS = new Set(['content-type', 'date', 'etag', 'last-modified', 'retry-after']);
const KEPT_HEADER_PREFIXES = ['x-ratelimit-', 'ratelimit-'];

const SHA256 = /^[0-9a-f]{64}$/;

/** One stored response, as written to `index.jsonl`. */
export interface EvidenceIndexLine {
  v: 1;
  sha256: string;
  bytes: number;
  /** The source that asked: a supplier id, or `web` for the keyless web check. */
  source: string;
  /** The source module's version, so a changed extractor or mapping is visible. */
  sourceVersion?: string;
  /** What was asked for, without query values a source marks secret (a supplier endpoint, or the page URL). */
  endpoint: string;
  /** The URL with only allowlisted query parameters kept. */
  url: string;
  /** The final URL after redirects, when it differs. */
  finalUrl?: string;
  /** SHA-256 of the request body, for a POST; absent for a GET. */
  requestBodySha256?: string;
  status: number;
  headers: Record<string, string>;
  /** The `Content-Encoding` seen on the wire: the stored bytes are decoded. */
  contentEncoding?: string;
  /** RFC 3339 UTC. */
  retrievedAt: string;
  tool: { name: string; version: string };
}

export type EvidenceRead =
  | { ok: true; body: Uint8Array }
  | { ok: false; reason: 'evidence-missing' | 'evidence-mismatch' };

/** Keep only the headers D9 names. */
export function keptHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(headers).sort()) {
    const lower = name.toLowerCase();
    if (KEPT_HEADERS.has(lower) || KEPT_HEADER_PREFIXES.some((p) => lower.startsWith(p))) out[lower] = headers[name]!;
  }
  return out;
}

/**
 * A URL with user info and fragment removed and only the allowlisted query
 * parameters kept. `'all'` keeps every parameter (a web page's query is part of
 * which page it is; a URL carrying a credential was refused before the fetch).
 */
export function redactUrl(raw: string, keepParams: ReadonlySet<string> | 'all'): string {
  const url = new URL(raw);
  url.username = '';
  url.password = '';
  url.hash = '';
  if (keepParams !== 'all') {
    for (const name of [...url.searchParams.keys()]) if (!keepParams.has(name)) url.searchParams.delete(name);
  }
  return url.href;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface EvidenceStoreOptions {
  /** The literal credential values to refuse. Default: from the environment. */
  secrets?: () => readonly string[];
}

export class EvidenceStore {
  readonly dir: string;
  private readonly secrets: () => readonly string[];
  private appendChain: Promise<void> = Promise.resolve();

  constructor(repoRoot: string, opts: EvidenceStoreOptions = {}) {
    this.dir = path.join(repoRoot, EVIDENCE_DIR);
    this.secrets = opts.secrets ?? (() => secretValues());
  }

  objectPath(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error(`not a SHA-256: ${sha256}`);
    return path.join(this.dir, 'objects', 'sha256', sha256.slice(0, 2), sha256);
  }

  private get indexPath(): string {
    return path.join(this.dir, 'index.jsonl');
  }

  private get tmpDir(): string {
    return path.join(this.dir, 'tmp');
  }

  /**
   * Store one response and append its index line. The body and the line are
   * both scanned before anything is written; a secret in either refuses the
   * whole write, naming the source. An object already present is not written
   * again (same bytes, same name).
   */
  async put(body: Uint8Array, meta: Omit<EvidenceIndexLine, 'v' | 'sha256' | 'bytes' | 'tool' | 'headers'> & { headers: Record<string, string> }): Promise<EvidenceIndexLine> {
    const values = this.secrets();
    const sha256 = sha256Hex(body);
    const line: EvidenceIndexLine = {
      v: 1,
      sha256,
      bytes: body.byteLength,
      source: meta.source,
      ...(meta.sourceVersion ? { sourceVersion: meta.sourceVersion } : {}),
      endpoint: meta.endpoint,
      url: meta.url,
      ...(meta.finalUrl && meta.finalUrl !== meta.url ? { finalUrl: meta.finalUrl } : {}),
      ...(meta.requestBodySha256 ? { requestBodySha256: meta.requestBodySha256 } : {}),
      status: meta.status,
      headers: keptHeaders(meta.headers),
      ...(meta.contentEncoding ? { contentEncoding: meta.contentEncoding } : {}),
      retrievedAt: meta.retrievedAt,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
    };
    const text = JSON.stringify(line) + '\n';
    assertNoSecret(body, `evidence from ${meta.source}`, values);
    assertNoSecret(text, `the evidence index line for ${meta.source}`, values);

    const target = this.objectPath(sha256);
    if (!existsSync(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      await mkdir(this.tmpDir, { recursive: true });
      const tmp = path.join(this.tmpDir, `${sha256}.${randomBytes(6).toString('hex')}`);
      await writeFile(tmp, body, { flag: 'wx' });
      await rename(tmp, target);
    }
    await this.append(text);
    return line;
  }

  /** Index appends are serialized so concurrent puts never interleave a line. */
  private append(text: string): Promise<void> {
    const next = this.appendChain.then(async () => {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.indexPath, text, 'utf8');
    });
    this.appendChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Read an object and prove it is the one named: a missing file is
   * `evidence-missing`, bytes that no longer hash to the name are
   * `evidence-mismatch` (D11). Never throws for either.
   */
  async read(sha256: string): Promise<EvidenceRead> {
    if (!SHA256.test(sha256)) return { ok: false, reason: 'evidence-missing' };
    let body: Buffer;
    try {
      body = await readFile(this.objectPath(sha256));
    } catch {
      return { ok: false, reason: 'evidence-missing' };
    }
    if (sha256Hex(body) !== sha256) return { ok: false, reason: 'evidence-mismatch' };
    return { ok: true, body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) };
  }

  /** Every index line, oldest first. A malformed line is skipped and counted, never fatal. */
  async index(): Promise<{ lines: EvidenceIndexLine[]; malformed: number }> {
    let text: string;
    try {
      text = await readFile(this.indexPath, 'utf8');
    } catch {
      return { lines: [], malformed: 0 };
    }
    const lines: EvidenceIndexLine[] = [];
    let malformed = 0;
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw) as EvidenceIndexLine;
        if (parsed && parsed.v === 1 && typeof parsed.sha256 === 'string' && SHA256.test(parsed.sha256)) lines.push(parsed);
        else malformed++;
      } catch {
        malformed++;
      }
    }
    return { lines, malformed };
  }

  /**
   * The newest stored response for the same request younger than `maxAgeMs`
   * at `nowMs`, whose object is intact: a rerun uses it instead of calling the
   * source (D12 `--max-age`). Same request means same source, URL and request
   * body hash.
   */
  async reusable(
    req: { source: string; url: string; requestBodySha256?: string },
    maxAgeMs: number,
    nowMs: number,
  ): Promise<EvidenceIndexLine | null> {
    const { lines } = await this.index();
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (l.source !== req.source || l.url !== req.url || (l.requestBodySha256 ?? '') !== (req.requestBodySha256 ?? '')) continue;
      const age = nowMs - Date.parse(l.retrievedAt);
      if (!(age >= 0 && age <= maxAgeMs)) continue;
      if ((await this.read(l.sha256)).ok) return l;
    }
    return null;
  }

  /**
   * `parts evidence gc`: delete only objects that no index line and no record
   * references (`referenced` are the hashes the record cites), and leftover
   * temp files from an interrupted write. Returns the deleted hashes.
   */
  async gc(referenced: Iterable<string> = []): Promise<string[]> {
    const keep = new Set<string>(referenced);
    for (const l of (await this.index()).lines) keep.add(l.sha256);
    const removed: string[] = [];
    const root = path.join(this.dir, 'objects', 'sha256');
    let shards: string[] = [];
    try {
      shards = await readdir(root);
    } catch {
      shards = [];
    }
    for (const shard of shards) {
      const dir = path.join(root, shard);
      if (!(await stat(dir)).isDirectory()) continue;
      for (const name of await readdir(dir)) {
        if (!SHA256.test(name) || name.slice(0, 2) !== shard || keep.has(name)) continue;
        await rm(path.join(dir, name), { force: true });
        removed.push(name);
      }
    }
    await rm(this.tmpDir, { recursive: true, force: true });
    return removed.sort();
  }
}
