/**
 * The committed verification record (add-part-verification D10, D7, D11, D14, D17).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RecordFileError,
  applyAcceptances,
  computeOutcome,
  factDigest,
  formatRecordFile,
  lapsedAcceptances,
  parseRecordFile,
  recordFileSha256,
  storedDiffers,
  withAlternates,
  writeRecordFile,
  type Acceptance,
  type VerificationFile,
  type VerificationRecord,
} from '../src/research/record.js';
import { SecretRefusedError } from '../src/util/redact.js';

const needs = { required: ['mpn', 'manufacturer', 'capacitance'], webRequired: ['mpn', 'capacitance'] };

function rec(over: Partial<VerificationRecord> = {}): VerificationRecord {
  return {
    component: 'CL21A106KAYNNNE',
    inputDigest: 'd1',
    policy: { version: 1, digest: 'p1' },
    asOf: '2026-12-24T09:00:00.000Z',
    tool: { name: 'copperhead', version: '0.0.0' },
    lookups: [{ source: 'lcsc', query: { code: 'C15850' }, status: 200, evidence: 'e1' }],
    facts: [
      { source: 'lcsc', field: 'mpn', raw: 'CL21A106KAYNNNE', locator: { kind: 'json', pointer: '/mpn' }, evidence: 'e1' },
      { source: 'lcsc', field: 'manufacturer', raw: 'Samsung', locator: { kind: 'json', pointer: '/mfr' }, evidence: 'e1' },
      { source: 'lcsc', field: 'capacitance', raw: '10uF', value: 1e-5, locator: { kind: 'json', pointer: '/c' }, evidence: 'e1' },
    ],
    verdicts: [
      { field: 'mpn', source: 'lcsc', result: 'match', facts: [0] },
      { field: 'manufacturer', source: 'lcsc', result: 'match', facts: [1] },
      { field: 'capacitance', source: 'lcsc', result: 'match', facts: [2] },
    ],
    status: 'VERIFIED',
    reasons: [],
    ...over,
  };
}

const mismatched = (): VerificationRecord => {
  const r = rec();
  r.facts[2] = { ...r.facts[2]!, raw: '1uF', value: 1e-6 };
  r.verdicts[2] = { ...r.verdicts[2]!, result: 'mismatch' };
  return r;
};

const acceptFor = (r: VerificationRecord, over: Partial<Acceptance> = {}): Acceptance => ({
  component: r.component,
  field: 'capacitance',
  source: 'lcsc',
  inputDigest: r.inputDigest,
  factDigest: r.facts[2] ? factDigest(r.facts[2]) : '',
  reason: 'datasheet says 1uF is a typo on LCSC',
  acceptedAt: '2026-12-24T10:00:00.000Z',
  ...over,
});

describe('the file format (D10)', () => {
  it('writes records in component order, each alternate after its component, every object in a fixed key order', () => {
    const file: VerificationFile = {
      records: [rec({ component: 'Z1' }), rec({ component: 'A1', alternate: 'B2' }), rec({ component: 'A1' }), rec({ component: 'A1', alternate: 'A9' })],
      acceptances: [],
    };
    const text = formatRecordFile(file);
    const parsed = JSON.parse(text) as VerificationFile;
    expect(parsed.records.map((r) => [r.component, r.alternate ?? null])).toEqual([['A1', null], ['A1', 'A9'], ['A1', 'B2'], ['Z1', null]]);
    expect(Object.keys(parsed.records[1]!)).toEqual(['component', 'alternate', 'inputDigest', 'policy', 'asOf', 'tool', 'lookups', 'facts', 'verdicts', 'status', 'reasons']);
    expect(Object.keys(parsed)).toEqual(['records', 'acceptances']);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('\n  "records": [\n');
  });

  it('the key order does not depend on the order the object was built in', () => {
    const r = rec();
    const shuffled = Object.fromEntries(Object.entries(r).reverse()) as unknown as VerificationRecord;
    expect(formatRecordFile({ records: [shuffled], acceptances: [] })).toBe(formatRecordFile({ records: [r], acceptances: [] }));
  });

  it('hashes the RFC 8785 form, so reformatting the file on disk keeps the hash', () => {
    const file: VerificationFile = { records: [rec()], acceptances: [] };
    const compact = parseRecordFile(JSON.stringify(JSON.parse(formatRecordFile(file))));
    expect(recordFileSha256(compact)).toBe(recordFileSha256(file));
    expect(recordFileSha256({ records: [rec({ asOf: '2026-12-25T09:00:00.000Z' })], acceptances: [] })).not.toBe(recordFileSha256(file));
  });

  it.each([
    ['not JSON', '{', /is not JSON/],
    ['no arrays', '{"records": {}}', /needs "records" and "acceptances" arrays/],
    ['a record without its digest', '{"records": [{"component": "X"}], "acceptances": []}', /records\[0\] is not a record/],
    ['a verdict with a bad result', JSON.stringify({ records: [rec({ verdicts: [{ field: 'mpn', source: 'lcsc', result: 'ok' as never, facts: [] }] })], acceptances: [] }), /has a verdict that is not/],
    ['a verdict citing a fact that does not exist', JSON.stringify({ records: [rec({ verdicts: [{ field: 'mpn', source: 'lcsc', result: 'match', facts: [7] }] })], acceptances: [] }), /citing fact 7, which does not exist/],
    ['an acceptance without a reason', JSON.stringify({ records: [], acceptances: [{ component: 'X', field: 'f', source: 's', inputDigest: 'd', factDigest: 'f' }] }), /acceptances\[0\] is not an acceptance/],
  ])('refuses a malformed file: %s', (_name, text, re) => {
    expect(() => parseRecordFile(text)).toThrow(RecordFileError);
    expect(() => parseRecordFile(text)).toThrow(re);
  });
});

describe('writing the file (D14)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ch-record-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes the formatted text and round-trips', async () => {
    const file = path.join(dir, 'docs', 'parts.verification.json');
    const data: VerificationFile = { records: [rec()], acceptances: [] };
    const text = await writeRecordFile(file, data, []);
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(formatRecordFile(parseRecordFile(text))).toBe(text);
  });

  it('refuses a secret-shaped string and a configured credential, and writes nothing', async () => {
    const file = path.join(dir, 'parts.verification.json');
    const shaped = rec({ lookups: [{ source: 'web', query: { url: 'https://x.test/?k=sk-abcdefghijklmnopqrstuvwxyz012345' }, status: 200 }] });
    await expect(writeRecordFile(file, { records: [shaped], acceptances: [] }, [])).rejects.toThrow(SecretRefusedError);
    const valued = rec({ reasons: ['hunter2-credential-value'] });
    await expect(writeRecordFile(file, { records: [valued], acceptances: [] }, ['hunter2-credential-value'])).rejects.toThrow(/the value of a configured credential/);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.copperhead-tmp`)).toBe(false);
  });
});

describe('status is computed, never trusted (D7, D11, D22)', () => {
  it('VERIFIED when every required field matches a supplier source', () => {
    expect(computeOutcome(rec(), needs, [])).toMatchObject({ status: 'VERIFIED', reasons: [] });
  });

  it('a hand-edited status is caught', () => {
    const r = mismatched();
    r.status = 'VERIFIED';
    const out = computeOutcome(r, needs, []);
    expect(out).toMatchObject({ status: 'CONFLICT', reasons: ['mismatch:capacitance@lcsc'] });
    expect(storedDiffers(r, out)).toEqual(['status: recorded VERIFIED, computed CONFLICT', 'reasons: recorded [], computed ["mismatch:capacitance@lcsc"]']);
  });

  it('a missing required field leaves it UNCONFIRMED (not-stated)', () => {
    const r = rec({ verdicts: rec().verdicts.slice(0, 2) });
    expect(computeOutcome(r, needs, [])).toMatchObject({ status: 'UNCONFIRMED', reasons: ['not-stated'] });
  });

  it('web verdicts never decide the status: a web mismatch is WEB-MISMATCH beside VERIFIED', () => {
    const r = rec();
    r.lookups.push({ source: 'web', query: { url: 'https://x.test/p' }, status: 200, evidence: 'e2' });
    r.facts.push({ source: 'web', field: 'capacitance', raw: '1 µF', locator: { kind: 'quote', url: 'https://x.test/p' }, evidence: 'e2' });
    r.verdicts.push({ field: 'capacitance', source: 'web', url: 'https://x.test/p', result: 'mismatch', facts: [3] });
    expect(computeOutcome(r, needs, [])).toMatchObject({ status: 'VERIFIED', web: 'WEB-MISMATCH' });
  });

  it('web-only and no-source are UNCONFIRMED with their reason', () => {
    const web = rec({ lookups: [{ source: 'web', query: { url: 'https://x.test/p' }, status: 200 }], facts: [], verdicts: [] });
    expect(computeOutcome(web, needs, [])).toMatchObject({ status: 'UNCONFIRMED', reasons: ['web-only'], web: 'WEB-PARTIAL' });
    expect(computeOutcome(rec({ lookups: [], facts: [], verdicts: [] }), needs, [])).toMatchObject({ status: 'UNCONFIRMED', reasons: ['no-source'] });
  });

  it('an alternate in CONFLICT makes its component a CONFLICT', () => {
    const own = computeOutcome(rec(), needs, []);
    const alt = computeOutcome(mismatched(), needs, []);
    expect(withAlternates(own, [alt])).toMatchObject({ status: 'CONFLICT', reasons: ['alternate-conflict'] });
    expect(withAlternates(own, [own])).toBe(own);
  });
});

describe('acceptances (D17)', () => {
  it('an acceptance covers its mismatch, leaving the part UNCONFIRMED (accepted-mismatch), not CONFLICT', () => {
    const r = mismatched();
    const out = computeOutcome(r, needs, [acceptFor(r)]);
    expect(out).toMatchObject({ status: 'UNCONFIRMED', reasons: ['accepted-mismatch'] });
    expect(out.verdicts[2]!.accepted).toBe(0);
    expect(lapsedAcceptances({ records: [r], acceptances: [acceptFor(r)] })).toEqual([]);
  });

  it('lapses when the part data changes (inputDigest)', () => {
    const r = mismatched();
    const a = acceptFor(r);
    const changed = { ...r, inputDigest: 'd2' };
    expect(computeOutcome(changed, needs, [a]).status).toBe('CONFLICT');
    expect(lapsedAcceptances({ records: [changed], acceptances: [a] })).toEqual([0]);
  });

  it('lapses when the source now says something else (factDigest)', () => {
    const r = mismatched();
    const a = acceptFor(r);
    r.facts[2] = { ...r.facts[2]!, raw: '2.2uF' };
    expect(computeOutcome(r, needs, [a]).status).toBe('CONFLICT');
    expect(lapsedAcceptances({ records: [r], acceptances: [a] })).toEqual([0]);
  });

  it('a web acceptance binds to its page', () => {
    const r = rec({ lookups: [{ source: 'web', query: { url: 'https://a.test/p' }, status: 200 }], facts: [], verdicts: [] });
    r.facts.push({ source: 'web', field: 'capacitance', raw: '1 µF', locator: { kind: 'quote' }, evidence: 'e' });
    r.verdicts.push({ field: 'capacitance', source: 'web', url: 'https://a.test/p', result: 'mismatch', facts: [0] });
    const a = acceptFor(r, { source: 'web', url: 'https://a.test/p', factDigest: factDigest(r.facts[0]!, 'https://a.test/p') });
    expect(applyAcceptances(r, [a])[0]!.accepted).toBe(0);
    expect(applyAcceptances(r, [{ ...a, url: 'https://b.test/p' }])[0]!.accepted).toBeUndefined();
    expect(computeOutcome(r, needs, [a]).web).toBe('WEB-PARTIAL');
  });

  it('ignores a stored `accepted` that no acceptance backs', () => {
    const r = mismatched();
    r.verdicts[2]!.accepted = 0;
    expect(computeOutcome(r, needs, []).status).toBe('CONFLICT');
  });
});
