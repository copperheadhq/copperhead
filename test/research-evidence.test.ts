/**
 * The local evidence store (add-part-verification D9, D11; part-verification
 * "Local evidence store"; safety-rails "Secrets never persist" and "Secrets
 * are redacted in logs and refused in evidence").
 */
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidenceStore, keptHeaders, redactUrl, sha256Hex } from '../src/research/evidence.js';
import { SecretRefusedError } from '../src/util/redact.js';
import { TOOL_VERSION } from '../src/util/version.js';

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), 'ch-evidence-'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);
const meta = (over: Partial<Parameters<EvidenceStore['put']>[1]> = {}) => ({
  source: 'web',
  endpoint: 'https://parts.test/p/CL21A106KAYNNNE',
  url: 'https://parts.test/p/CL21A106KAYNNNE',
  status: 200,
  headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'session=abc', Date: 'Thu, 17 Dec 2026 10:00:00 GMT', ETag: '"x"', 'X-RateLimit-Remaining': '99', Server: 'nginx' },
  retrievedAt: '2026-12-17T10:00:00.000Z',
  ...over,
});

/** Every byte under the evidence dir, to prove nothing secret reached disk. */
async function allBytes(dir: string): Promise<string> {
  if (!existsSync(dir)) return '';
  let out = '';
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out += await readFile(path.join(e.parentPath ?? (e as unknown as { path: string }).path, e.name), 'latin1');
  }
  return out;
}

describe('content-addressed objects', () => {
  it('stores the exact bytes at objects/sha256/<2>/<64> and writes one index line', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const body = enc('<p>Rated Voltage: 25 V</p>');
    const line = await store.put(body, meta());
    const hash = sha256Hex(body);
    expect(line.sha256).toBe(hash);
    const file = path.join(repo, '.copperhead', 'evidence', 'objects', 'sha256', hash.slice(0, 2), hash);
    expect(Buffer.compare(await readFile(file), Buffer.from(body))).toBe(0);
    const index = (await readFile(path.join(repo, '.copperhead', 'evidence', 'index.jsonl'), 'utf8')).trim().split('\n');
    expect(index).toHaveLength(1);
    expect(JSON.parse(index[0]!)).toEqual({
      v: 1,
      sha256: hash,
      bytes: body.byteLength,
      source: 'web',
      endpoint: 'https://parts.test/p/CL21A106KAYNNNE',
      url: 'https://parts.test/p/CL21A106KAYNNNE',
      status: 200,
      headers: { 'content-type': 'text/html', date: 'Thu, 17 Dec 2026 10:00:00 GMT', etag: '"x"', 'x-ratelimit-remaining': '99' },
      retrievedAt: '2026-12-17T10:00:00.000Z',
      tool: { name: 'copperhead', version: TOOL_VERSION },
    });
  });

  it('keeps only the allowlisted headers (no Set-Cookie, no Server)', () => {
    expect(keptHeaders({ 'Set-Cookie': 'a', Server: 'b', 'Content-Type': 'c', 'RateLimit-Reset': '1' })).toEqual({ 'content-type': 'c', 'ratelimit-reset': '1' });
  });

  it('writes an object once; a second put of the same bytes adds only an index line', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    await store.put(enc('same'), meta());
    await store.put(enc('same'), meta({ retrievedAt: '2026-12-17T11:00:00.000Z' }));
    const shard = path.join(repo, '.copperhead', 'evidence', 'objects', 'sha256', sha256Hex('same').slice(0, 2));
    expect(await readdir(shard)).toHaveLength(1);
    expect((await store.index()).lines).toHaveLength(2);
  });

  it('stores a non-2xx final response too, so not-found is provable', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const line = await store.put(enc('Not Found'), meta({ status: 404 }));
    expect(line.status).toBe(404);
    expect(await store.read(line.sha256)).toEqual({ ok: true, body: expect.any(Uint8Array) });
  });

  it('records the final URL and the content encoding when given', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const line = await store.put(enc('x'), meta({ finalUrl: 'https://parts.test/b', contentEncoding: 'gzip' }));
    expect(line).toMatchObject({ finalUrl: 'https://parts.test/b', contentEncoding: 'gzip' });
  });

  it('leaves no temp file behind and survives concurrent puts with whole index lines', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.put(enc(`page ${i % 5}`), meta({ endpoint: `e${i}` }))));
    const { lines, malformed } = await store.index();
    expect(lines).toHaveLength(25);
    expect(malformed).toBe(0);
    expect(await readdir(path.join(repo, '.copperhead', 'evidence', 'tmp'))).toEqual([]);
  });
});

describe('reading proves the bytes (D11)', () => {
  it('a changed byte is evidence-mismatch, a missing object evidence-missing', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const line = await store.put(enc('Rated Voltage: 25 V'), meta());
    expect((await store.read(line.sha256)).ok).toBe(true);
    await writeFile(store.objectPath(line.sha256), 'Rated Voltage: 26 V');
    expect(await store.read(line.sha256)).toEqual({ ok: false, reason: 'evidence-mismatch' });
    await rm(store.objectPath(line.sha256));
    expect(await store.read(line.sha256)).toEqual({ ok: false, reason: 'evidence-missing' });
  });

  it('a name that is not a SHA-256 is missing, never a path', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    expect(await store.read('../../../etc/passwd')).toEqual({ ok: false, reason: 'evidence-missing' });
    expect(() => store.objectPath('../x')).toThrow();
  });

  it('skips and counts a malformed index line', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    await store.put(enc('a'), meta());
    await writeFile(path.join(store.dir, 'index.jsonl'), (await readFile(path.join(store.dir, 'index.jsonl'), 'utf8')) + '{not json\n{"v":1,"sha256":"zz"}\n');
    const { lines, malformed } = await store.index();
    expect(lines).toHaveLength(1);
    expect(malformed).toBe(2);
  });
});

describe('secrets fail closed (D14)', () => {
  const KEY = 'lcsc-key-value-0123456789';

  it('refuses a response that echoes the configured LCSC_API_KEY value, naming the source, with nothing on disk', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [KEY] });
    const err = await store.put(enc(`{"echo":"${KEY}"}`), meta({ source: 'lcsc' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretRefusedError);
    expect((err as Error).message).toContain('lcsc');
    expect(await allBytes(store.dir)).not.toContain(KEY);
    expect((await store.index()).lines).toHaveLength(0);
  });

  it('refuses an index line whose URL carries a secret, and writes no object either', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [KEY] });
    await expect(store.put(enc('clean'), meta({ url: `https://parts.test/?k=${KEY}` }))).rejects.toBeInstanceOf(SecretRefusedError);
    expect(await allBytes(store.dir)).toBe('');
  });

  it('refuses a body holding a generated API key shape even when not configured', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    await expect(store.put(enc('token sk-proj-a1b2c3d4e5f6g7h8i9j0'), meta())).rejects.toBeInstanceOf(SecretRefusedError);
  });

  it('stores a page with sk-SK locale tags and the word sk-hynix', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const line = await store.put(enc('<link hreflang="sk-SK"><p>sk-hynix H5AN8G6NCJR</p>'), meta());
    expect((await store.read(line.sha256)).ok).toBe(true);
  });

  it('reads the environment by default', async () => {
    const before = process.env.DIGIKEY_CLIENT_ID;
    process.env.DIGIKEY_CLIENT_ID = 'digikey-client-id-abcdef0123';
    try {
      const store = new EvidenceStore(repo);
      await expect(store.put(enc('id=digikey-client-id-abcdef0123'), meta({ source: 'digikey' }))).rejects.toThrow(/digikey/);
    } finally {
      if (before === undefined) delete process.env.DIGIKEY_CLIENT_ID;
      else process.env.DIGIKEY_CLIENT_ID = before;
    }
  });
});

describe('stored URLs keep only allowlisted parameters', () => {
  it("drops LCSC's key, nonce and signature (spec scenario)", () => {
    const url = redactUrl('https://ips.lcsc.com/rest/wmsc2agent/product/info/C15850?key=K&nonce=N&signature=S&timestamp=1', new Set(['timestamp']));
    expect(url).toBe('https://ips.lcsc.com/rest/wmsc2agent/product/info/C15850?timestamp=1');
    expect(url).not.toMatch(/key=|nonce=|signature=/);
  });

  it('keeps a web page query, drops user info and fragment', () => {
    expect(redactUrl('https://u:p@parts.test/a?id=7#x', 'all')).toBe('https://parts.test/a?id=7');
  });
});

describe('reuse within --max-age (D12)', () => {
  const DAY = 86_400_000;
  const now = Date.parse('2026-12-17T12:00:00Z');

  it('reuses the newest intact response younger than max-age for the same request', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    await store.put(enc('old'), meta({ retrievedAt: '2026-12-10T12:00:00.000Z' }));
    const fresh = await store.put(enc('new'), meta({ retrievedAt: '2026-12-16T12:00:00.000Z' }));
    expect((await store.reusable({ source: 'web', url: meta().url }, 7 * DAY, now))?.sha256).toBe(fresh.sha256);
    expect(await store.reusable({ source: 'web', url: meta().url }, 0.5 * DAY, now)).toBeNull();
    expect(await store.reusable({ source: 'web', url: 'https://parts.test/other' }, 7 * DAY, now)).toBeNull();
    expect(await store.reusable({ source: 'lcsc', url: meta().url }, 7 * DAY, now)).toBeNull();
    expect(await store.reusable({ source: 'web', url: meta().url, requestBodySha256: 'ab' }, 7 * DAY, now)).toBeNull();
  });

  it('skips a reusable response whose object was tampered with, falling back to an older intact one', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const older = await store.put(enc('older'), meta({ retrievedAt: '2026-12-15T12:00:00.000Z' }));
    const newer = await store.put(enc('newer'), meta({ retrievedAt: '2026-12-16T12:00:00.000Z' }));
    await writeFile(store.objectPath(newer.sha256), 'tampered');
    expect((await store.reusable({ source: 'web', url: meta().url }, 7 * DAY, now))?.sha256).toBe(older.sha256);
  });

  it('never reuses a response dated in the future', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    await store.put(enc('x'), meta({ retrievedAt: '2026-12-18T12:00:00.000Z' }));
    expect(await store.reusable({ source: 'web', url: meta().url }, 7 * DAY, now)).toBeNull();
  });
});

describe('parts evidence gc', () => {
  it('deletes only objects no index line or record references, and stray temp files', async () => {
    const store = new EvidenceStore(repo, { secrets: () => [] });
    const indexed = await store.put(enc('indexed'), meta());
    const orphan = sha256Hex('orphan');
    const cited = sha256Hex('cited by the record');
    for (const [h, body] of [[orphan, 'orphan'], [cited, 'cited by the record']] as const) {
      await mkdir(path.dirname(store.objectPath(h)), { recursive: true });
      await writeFile(store.objectPath(h), body);
    }
    await mkdir(path.join(store.dir, 'tmp'), { recursive: true });
    await writeFile(path.join(store.dir, 'tmp', 'half-written'), 'x');
    expect(await store.gc([cited])).toEqual([orphan]);
    expect(existsSync(store.objectPath(indexed.sha256))).toBe(true);
    expect(existsSync(store.objectPath(cited))).toBe(true);
    expect(existsSync(store.objectPath(orphan))).toBe(false);
    expect(existsSync(path.join(store.dir, 'tmp'))).toBe(false);
  });

  it('is a no-op on a repo with no store', async () => {
    expect(await new EvidenceStore(repo).gc()).toEqual([]);
  });
});
