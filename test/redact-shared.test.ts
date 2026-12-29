/**
 * The one secret rule set shared by add-part-verification (D14) and
 * add-part-research-tools (D9): what a secret is, and redact-or-refuse
 * depending on what is written.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Transcript } from '../src/agent/transcript.js';
import { assertNoSecret, findSecret, MIN_SECRET_VALUE_LENGTH, redactSecrets, SecretRefusedError, secretValues } from '../src/util/redact.js';

describe('what is a secret', () => {
  it('takes the value of every *_KEY, *_SECRET and *_TOKEN var and of credentials the suffix rule misses', () => {
    const env = {
      LCSC_API_KEY: 'lcsc-key-1234567890',
      MY_SERVICE_SECRET: 'service-secret-123',
      CI_TOKEN: 'ci-token-abcdefgh',
      DIGIKEY_CLIENT_ID: 'digikey-id-abcdefg',
      JLCPCB_APP_ID: 'jlcpcb-app-id-1234',
      HOME: '/home/someone-long-path',
      KEYBOARD: 'not-a-secret-value',
    };
    expect(secretValues(env).sort()).toEqual(['ci-token-abcdefgh', 'digikey-id-abcdefg', 'jlcpcb-app-id-1234', 'lcsc-key-1234567890', 'service-secret-123']);
  });

  it('takes extra credential names a configured source or provider names', () => {
    expect(secretValues({ ACME_CLIENT_ID: 'acme-client-id-1234' }, ['ACME_CLIENT_ID'])).toEqual(['acme-client-id-1234']);
  });

  it(`ignores values shorter than ${MIN_SECRET_VALUE_LENGTH} characters, so FOO_TOKEN=1 does not blank every 1`, () => {
    expect(secretValues({ FOO_TOKEN: '1', BAR_KEY: 'true', OK_KEY: '12345678' })).toEqual(['12345678']);
  });

  it('orders values longest first, so a value containing another is replaced whole', () => {
    const values = secretValues({ A_KEY: 'abcdefgh', B_KEY: 'abcdefgh-longer' });
    expect(values).toEqual(['abcdefgh-longer', 'abcdefgh']);
    expect(redactSecrets('x abcdefgh-longer y', values)).toBe('x [REDACTED] y');
  });
});

describe('logs redact and continue', () => {
  it('replaces the value of DIGIKEY_CLIENT_ID in a transcript line (spec scenario)', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ch-redact-'));
    const before = process.env.DIGIKEY_CLIENT_ID;
    process.env.DIGIKEY_CLIENT_ID = 'digikey-client-0123456789';
    try {
      const t = new Transcript(repo);
      await t.init();
      await t.event('note', { said: 'using id digikey-client-0123456789 now' });
      const text = await readFile(t.jsonlPath, 'utf8');
      expect(text).not.toContain('digikey-client-0123456789');
      expect(text).toContain('[REDACTED]');
    } finally {
      if (before === undefined) delete process.env.DIGIKEY_CLIENT_ID;
      else process.env.DIGIKEY_CLIENT_ID = before;
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('also catches the JSON-escaped form of a value with a quote or backslash', () => {
    const value = 'pa"ss\\word-123456';
    expect(redactSecrets(JSON.stringify({ v: value }), [value])).toBe('{"v":"[REDACTED]"}');
  });

  it('keeps the existing patterns', () => {
    expect(redactSecrets('key sk-abc123def456ghi789', [])).toBe('key [REDACTED]');
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnop1234', [])).toContain('[REDACTED]');
  });
});

describe('evidence and committed files fail closed', () => {
  it('refuses a configured value in text and in bytes, naming where', () => {
    const v = ['lcsc-secret-0123456789'];
    expect(() => assertNoSecret('x lcsc-secret-0123456789', 'evidence from lcsc', v)).toThrow(SecretRefusedError);
    expect(() => assertNoSecret(new TextEncoder().encode('lcsc-secret-0123456789'), 'docs/parts.verification.json', v)).toThrow(/parts\.verification\.json/);
  });

  it('refuses generated key shapes, bearer tokens and forge tokens', () => {
    for (const s of ['sk-proj-a1b2c3d4e5f6g7h8i9j0', 'Bearer abcdefghij0123456789', 'ghp_' + 'a'.repeat(36), 'AIza' + 'b'.repeat(30)]) {
      expect(findSecret(s, [])).toBe('pattern');
    }
  });

  it('does not refuse third-party text that only looks like the loose sk- rule', () => {
    for (const s of ['<link hreflang="sk-SK">', 'sk-hynix DRAM', 'mask-defined', 'risk-free']) expect(findSecret(s, [])).toBeNull();
  });

  it('scans bytes one byte per char, so a key after invalid UTF-8 is still found', () => {
    const bytes = new Uint8Array([0xff, 0xfe, ...new TextEncoder().encode(' sk-proj-a1b2c3d4e5f6g7h8i9j0')]);
    expect(findSecret(bytes, [])).toBe('pattern');
  });
});
