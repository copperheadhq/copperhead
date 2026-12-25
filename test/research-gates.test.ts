/**
 * The gates on the verification record (add-part-verification step 4): what
 * `check`, `export bom` and `parts accept` do with docs/parts.verification.json,
 * offline. Records come from real `parts verify --web` runs against the local
 * server; supplier records, which no source of this version writes yet, are
 * built by hand to exercise the shared CONFLICT and VERIFIED paths.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { runCheck, checkVerification } from '../src/commands/check.js';
import { runExportBom } from '../src/commands/export.js';
import { PartsError, runPartsAccept, runPartsRender } from '../src/commands/parts.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { storeOutcomes } from '../src/research/gates.js';
import { formatRecordFile, type VerificationFile, type VerificationRecord } from '../src/research/record.js';
import { targetsOf, type VerifyTarget } from '../src/research/target.js';
import { judgeWebFact } from '../src/research/web/prove.js';
import { SecretRefusedError } from '../src/util/redact.js';
import { BAD, C5, MISMATCH_PAGE, R3, RUN_AT, SHOP, ScriptedFinder, c5Candidates, fixture, r3Candidates, webVerifyHarness, type Obj } from './support/web-verify.js';

const h = webVerifyHarness();
const { serve, writeManifest, recordText, record, run, replay } = h;

const DAY = 86_400_000;
const recFile = () => path.join(h.repo, 'docs', 'parts.verification.json');
const writeRecord = (f: VerificationFile) => writeFile(recFile(), formatRecordFile(f));
const gates = (now = RUN_AT) => checkVerification(h.repo, 'docs', now).then((g) => g!);
const targets = async (): Promise<VerifyTarget[]> => targetsOf(parseManifest(await readFile(path.join(h.repo, 'docs', 'parts.intent.json'), 'utf8')).manifest!).targets;

const OTHER = 'https://other.test/C5';
const matchPage = () => serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
const badPage = (p = '/reseller.test/C5') => serve(p, MISMATCH_PAGE);
const bad = (url = BAD) => ({ field: 'voltage', url, quote: 'Rated Voltage 16V' });

/** A web-only run: C5 matches on SHOP, and (with `mismatch`) BAD says 16 V. */
async function webRun(opts: { mismatch?: boolean; other?: boolean } = {}) {
  matchPage();
  if (opts.mismatch) badPage();
  if (opts.other) badPage('/other.test/C5');
  const cands = [...c5Candidates(SHOP), ...(opts.mismatch ? [bad()] : []), ...(opts.other ? [bad(OTHER)] : [])];
  return run(new ScriptedFinder(() => ({ candidates: cands })));
}

/**
 * Give C5 a supplier result by hand: an lcsc lookup and a fact and verdict per
 * required field, all matching unless `mismatch` names one. The stored
 * outcome is computed as a writer would.
 */
async function withSupplier(mismatch?: string, alternate?: string): Promise<void> {
  const ts = await targets();
  const file = await record();
  const t = ts.find((x) => x.component === 'CL21A106KAYNNNE' && x.alternate === alternate)!;
  const recs = file.records.map((r): VerificationRecord => {
    if (r.component !== t.component || r.alternate !== alternate) return r;
    const facts = [...r.facts];
    const verdicts = [...r.verdicts];
    for (const field of t.required) {
      facts.push({ source: 'lcsc', field, raw: field === mismatch ? '16V' : `as-stated-${field}`, locator: { kind: 'json-pointer', pointer: `/${field}` }, evidence: 'e'.repeat(64) });
      verdicts.push({ field, source: 'lcsc', result: field === mismatch ? 'mismatch' : 'match', facts: [facts.length - 1] });
    }
    return { ...r, lookups: [...r.lookups, { source: 'lcsc', query: { code: 'C15850' }, status: 200, evidence: 'e'.repeat(64) }], facts, verdicts };
  });
  await writeRecord(storeOutcomes({ records: recs, acceptances: file.acceptances }, ts, new Set([t.component])).file);
}

const editRecord = async (f: (file: VerificationFile) => void) => {
  const file = await record();
  f(file);
  await writeRecord(file);
};

const exportBom = (extra: Partial<Parameters<typeof runExportBom>[0]> = {}) =>
  runExportBom({ repoRoot: h.repo, supplier: 'jlcpcb', boards: 1, spares: 0, includeUnverified: false, allowIncomplete: true, now: () => RUN_AT, ...extra });

const accept = (extra: Partial<Parameters<typeof runPartsAccept>[0]> = {}) =>
  runPartsAccept({ repoRoot: h.repo, name: 'C5', field: 'voltage', source: 'web', url: BAD, reason: 'datasheet p.3: 25 V', now: () => RUN_AT + 3_600_000, secrets: () => [], ...extra });

describe('a committed web fact is judged again from its raw', () => {
  it('every verdict of a real run recomputes to what was recorded', async () => {
    await writeManifest([C5(), R3()]);
    serve('/shop.test/p/R3', fixture('distributor-resistor.html'));
    matchPage();
    badPage();
    await run(new ScriptedFinder((input) => ({ candidates: input.mpn === 'RC0603FR-0710KL' ? r3Candidates : [...c5Candidates(SHOP), bad()] })));
    const ts = await targets();
    let judged = 0;
    for (const r of (await record()).records) {
      const t = ts.find((x) => x.component === r.component)!;
      for (const v of r.verdicts.filter((x) => x.facts.length)) {
        expect([r.component, v.field, v.url, judgeWebFact(t, { field: v.field, raw: r.facts[v.facts[0]!]!.raw! })]).toEqual([r.component, v.field, v.url, v.result]);
        judged++;
      }
    }
    expect(judged).toBeGreaterThan(8);
    expect((await gates()).errors).toEqual([]);
  });
});

describe('check reads the record offline', () => {
  it('a web mismatch is a warning naming the ref, field, URL and quote, and check passes', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    const g = await gates();
    expect(g.ok).toBe(true);
    expect(g.errors).toEqual([]);
    expect(g.warnings.join('\n')).toMatch(/C5 \(CL21A106KAYNNNE\): the web says voltage is 16V: "Rated Voltage 16V" \(https:\/\/reseller\.test\/C5\)/);
  });

  it('a web verdict edited from mismatch to match is an error naming the ref and field', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await editRecord((f) => {
      f.records[0]!.verdicts.find((v) => v.url === BAD && v.field === 'voltage')!.result = 'match';
    });
    const g = await gates();
    expect(g.ok).toBe(false);
    expect(g.errors.join('\n')).toMatch(/C5 \(CL21A106KAYNNNE\): a verdict differs from its committed fact under the same policy \(edited by hand\?\): voltage at the web \(https:\/\/reseller\.test\/C5\): recorded match, computed mismatch from "16V"/);
    // the recomputed result is what counts: still a web mismatch
    expect(g.parts[0]!.web).toBe('WEB-MISMATCH');
  });

  it('the same difference under another policy is a warning, and the recomputed result shown', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await editRecord((f) => {
      f.records[0]!.policy = { version: 0, digest: '0'.repeat(64) };
      f.records[0]!.verdicts.find((v) => v.url === BAD && v.field === 'voltage')!.result = 'match';
    });
    const g = await gates();
    expect(g.errors).toEqual([]);
    expect(g.warnings.join('\n')).toMatch(/verified under an older policy \(000000000000\); recomputed now: voltage at the web .* recorded match, computed mismatch/);
  });

  it('a stored web result or status edited by hand is an error, whatever the policy', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await editRecord((f) => {
      f.records[0]!.web = 'WEB-MATCH';
      f.records[0]!.policy = { version: 0, digest: '0'.repeat(64) };
    });
    expect((await gates()).errors.join('\n')).toMatch(/the stored web: recorded WEB-MATCH, computed WEB-MISMATCH/);
  });

  it('a web verdict that says match but cites no fact is an error', async () => {
    await writeManifest([C5()]);
    await webRun();
    await editRecord((f) => {
      f.records[0]!.verdicts.push({ field: 'voltage', source: 'web', url: SHOP, result: 'match', facts: [] });
    });
    expect((await gates()).errors.join('\n')).toMatch(/the voltage at the web \(https:\/\/shop\.test\/p\/C5\) verdict says match but cites no fact/);
  });

  it('a part edited after verification is stale: a warning, counted unverified, and not gated', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await writeManifest([C5('C5', { specs: { technology: 'mlcc', voltage: '16V', tolerance: '±10%', dielectric: 'X5R' } })]);
    const g = await gates();
    expect(g.ok).toBe(true);
    expect(g.parts[0]).toMatchObject({ state: 'stale' });
    expect(g.warnings.join('\n')).toMatch(/C5 \(CL21A106KAYNNNE\): its verification is stale: the part data changed after it was verified/);
    expect(g.warnings.join('\n')).not.toMatch(/the web says/);
  });

  it('a record from long ago is flagged with its age; nothing else changes', async () => {
    await writeManifest([C5()]);
    await webRun();
    const fresh = await gates();
    const old = await gates(RUN_AT + 90 * DAY);
    expect(old.ok).toBe(fresh.ok);
    expect(old.warnings).toContain('C5 (CL21A106KAYNNNE): its verification is 90 days old (as of 2026-12-24); `copperhead parts verify C5` refreshes it');
    expect(fresh.warnings.join('\n')).not.toMatch(/days old/);
  });

  it('a supplier CONFLICT fails check, and an alternate\'s CONFLICT is not hidden', async () => {
    await writeManifest([C5('C5', { alternates: [{ manufacturer: 'Murata', mpn: 'GRM21BR61E106KA73L' }] })]);
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    await withSupplier(undefined);
    expect((await gates()).parts[0]).toMatchObject({ status: 'VERIFIED' });
    await withSupplier('voltage', 'GRM21BR61E106KA73L');
    const g = await gates();
    expect(g.ok).toBe(false);
    expect(g.parts[0]).toMatchObject({ status: 'CONFLICT', reasons: ['alternate-conflict'] });
    expect(g.errors).toContain('C5 (CL21A106KAYNNNE) (alternate GRM21BR61E106KA73L) is CONFLICT: lcsc says voltage is 16V, against the manifest');
    // both records saying VERIFIED is caught as a stored status that differs
    await editRecord((f) => {
      for (const r of f.records) {
        r.status = 'VERIFIED';
        r.reasons = [];
      }
    });
    expect((await gates()).errors.join('\n')).toMatch(/the stored status: recorded VERIFIED, computed CONFLICT/);
  });

  it('a record for a part no longer in the manifest is reported and ignored', async () => {
    await writeManifest([C5(), R3()]);
    serve('/shop.test/p/R3', fixture('distributor-resistor.html'));
    await run(new ScriptedFinder(() => ({ candidates: r3Candidates })), { names: ['R3'] });
    await writeManifest([C5()]);
    const g = await gates();
    expect(g.ok).toBe(true);
    expect(g.parts).toEqual([]);
    expect(g.warnings.join('\n')).toMatch(/has a record for RC0603FR-0710KL, which is not a verifiable part of the manifest any more; it is ignored/);
  });

  it('a record file that is not one fails check', async () => {
    await writeManifest([C5()]);
    await writeFile(recFile(), '{"records": 3}');
    const g = await gates();
    expect(g.ok).toBe(false);
    expect(g.errors.join('\n')).toMatch(/is not a verification record file/);
  });

  it('runCheck counts verification errors in its exit and stays silent without a record', async () => {
    await writeManifest([C5()]);
    await runPartsRender(h.repo);
    const quiet = await runCheck(h.repo, () => {});
    expect(quiet.verification).toBeNull();
    await webRun({ mismatch: true });
    const lines: string[] = [];
    const warned = await runCheck(h.repo, (l) => lines.push(l), { now: () => RUN_AT });
    expect(warned.ok).toBe(quiet.ok);
    expect(lines.join('\n')).toMatch(/verification warning: C5 \(CL21A106KAYNNNE\): the web says voltage is 16V/);
    await editRecord((f) => {
      f.records[0]!.verdicts.find((v) => v.url === BAD && v.field === 'voltage')!.result = 'match';
    });
    expect((await runCheck(h.repo, () => {}, { now: () => RUN_AT })).ok).toBe(false);
  });
});

describe('export bom reads the record', () => {
  const prepared = async (parts: Obj[] = [C5()]) => {
    await writeManifest(parts);
    await runPartsRender(h.repo);
  };
  const csv = () => path.join(h.repo, 'outputs', 'jlcpcb-bom.csv');

  it('a web mismatch refuses the order whatever the flags, naming the part, URL and quote', async () => {
    await prepared();
    await webRun({ mismatch: true });
    await expect(exportBom({ includeUnverified: true })).rejects.toThrow(/C5 \(CL21A106KAYNNNE\): the web says voltage is 16V: "Rated Voltage 16V" \(https:\/\/reseller\.test\/C5\) \(WEB-MISMATCH\)/);
    expect(existsSync(csv())).toBe(false);
  });

  it('a web match is not enough: the part is left out as unverified, with its URLs and quotes listed', async () => {
    await prepared();
    await webRun();
    const res = await exportBom();
    expect(res.excluded.map((e) => [e.row.refdes, e.reason])).toEqual([['C5', 'UNVERIFIED']]);
    const review = res.warnings.find((w) => w.startsWith('REVIEW'))!;
    expect(review).toMatch(/^REVIEW \(WEB-MATCH, not verified\): C5 \(CL21A106KAYNNNE\) has web proof/);
    expect(review).toContain('voltage match: https://shop.test/p/C5 "Voltage - Rated 25V"');
    expect(res.verification!.parts[0]).toMatchObject({ component: 'CL21A106KAYNNNE', status: 'UNCONFIRMED', web: 'WEB-MATCH', asOf: '2026-12-24T09:00:00.000Z' });
  });

  it('a supplier CONFLICT refuses even with --allow-incomplete', async () => {
    await prepared();
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    await withSupplier('voltage');
    await expect(exportBom({ allowIncomplete: true, includeUnverified: true })).rejects.toThrow(/C5 \(CL21A106KAYNNNE\): lcsc says voltage is 16V \(CONFLICT\)/);
    expect(existsSync(csv())).toBe(false);
  });

  it('a hand edit of the stored status does not open the gate', async () => {
    await prepared();
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    await withSupplier('voltage');
    await editRecord((f) => {
      f.records[0]!.status = 'VERIFIED';
      f.records[0]!.reasons = [];
    });
    await expect(exportBom()).rejects.toThrow(/\(CONFLICT\)/);
  });

  it('a current VERIFIED record orders a part a person has not marked verified, and says so', async () => {
    await prepared();
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    await withSupplier();
    const res = await exportBom();
    expect(res.included.map((r) => r.refdes)).toEqual(['C5']);
    expect(res.warnings.join('\n')).toMatch(/VERIFIED by its record: C5 \(CL21A106KAYNNNE\) is included on docs\/parts\.verification\.json as of 2026-12-24, not on a person's "verified"/);
    expect(await readFile(path.join(h.repo, 'docs', 'parts.intent.json'), 'utf8')).not.toMatch(/"verified": true/);
  });

  it('a stale VERIFIED record orders nothing', async () => {
    await prepared();
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    await withSupplier();
    await prepared([C5('C5', { specs: { technology: 'mlcc', voltage: '16V', tolerance: '±10%', dielectric: 'X5R' } })]);
    const res = await exportBom();
    expect(res.excluded.map((e) => [e.row.refdes, e.reason])).toEqual([['C5', 'UNVERIFIED']]);
  });

  it('an accepted web mismatch does not refuse, and --json lists it with its reason', async () => {
    await prepared();
    await webRun({ mismatch: true });
    await accept();
    const res = await exportBom({ includeUnverified: true });
    expect(existsSync(csv())).toBe(true);
    expect(res.verification!.parts[0]!.accepted).toEqual([{ field: 'voltage', source: 'web', url: BAD, reason: 'datasheet p.3: 25 V' }]);
  });

  it('a record file that cannot be read refuses the export', async () => {
    await prepared();
    await writeFile(recFile(), 'not json');
    await expect(exportBom()).rejects.toThrow(/is not JSON .*does not export without it/);
  });

  it('without a record the export is unchanged', async () => {
    await prepared();
    const res = await exportBom();
    expect(res.verification).toBeNull();
    expect(res.warnings.join('\n')).not.toMatch(/VERIFICATION|REVIEW/);
  });
});

describe('parts accept (D17, D26)', () => {
  it('a distributor typo is accepted per page: that page stops counting, another page with the same value still does', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true, other: true });
    const res = await accept();
    expect(res).toMatchObject({ index: 0, raw: '16V', status: 'UNCONFIRMED', web: 'WEB-MISMATCH', acceptance: { component: 'CL21A106KAYNNNE', field: 'voltage', source: 'web', url: BAD, reason: 'datasheet p.3: 25 V', acceptedAt: '2026-12-24T10:00:00.000Z' } });
    const g = await gates();
    expect(g.errors).toEqual([]);
    expect(g.notes).toContain('C5 (CL21A106KAYNNNE): accepted voltage mismatch at the web (https://reseller.test/C5): datasheet p.3: 25 V');
    expect(g.parts[0]!.webMismatches.map((w) => w.url)).toEqual([OTHER]);
    // the offline replay keeps the acceptance and agrees
    const replayed = await replay();
    expect(replayed.parts[0]!.web).toBe('WEB-MISMATCH');
    await accept({ url: OTHER });
    expect((await replay()).parts[0]!.web).not.toBe('WEB-MISMATCH');
    expect((await gates()).parts[0]!.webMismatches).toEqual([]);
  });

  it('writes the stored outcome with the acceptance, so check finds nothing edited', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await accept();
    const rec = (await record()).records[0]!;
    // the shop page matches every web-checkable field and the accepted page no longer counts
    expect(rec.web).toBe('WEB-MATCH');
    expect((await gates()).errors).toEqual([]);
  });

  it('lapses when the page states another value, and the mismatch counts again', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await accept();
    serve('/reseller.test/C5', MISMATCH_PAGE.replace('16V', '10V'));
    await run(new ScriptedFinder(() => ({ candidates: [{ field: 'voltage', url: BAD, quote: 'Rated Voltage 10V' }] })));
    const g = await gates();
    expect(g.parts[0]!.web).toBe('WEB-MISMATCH');
    expect(g.lapsed).toEqual([0]);
    expect(g.warnings.join('\n')).toMatch(/acceptances\[0\] \(CL21A106KAYNNNE voltage at the web \(https:\/\/reseller\.test\/C5\)\) covers no current mismatch: it lapsed and is kept/);
  });

  it('lapses when the part data changes', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await accept();
    await writeManifest([C5('C5', { specs: { technology: 'mlcc', voltage: '35V', tolerance: '±10%', dielectric: 'X5R' } })]);
    expect((await gates()).lapsed).toEqual([0]);
  });

  it.each([
    ['without a reason', { reason: '  ' }, /needs --reason <text>/],
    ['for an identity field', { field: 'mpn', source: 'lcsc', url: undefined }, /an mpn mismatch cannot be accepted: a wrong MPN behind a part number places a different part \(#535\)/],
    ['for the web without a page', { url: undefined }, /--source web needs --url <url>/],
    ['with a page for another source', { source: 'lcsc' }, /--url is only for --source web/],
    ['for a page with no current mismatch', { url: SHOP }, /has no current voltage at the web \(https:\/\/shop\.test\/p\/C5\) mismatch to accept\. Its current mismatches: voltage --source web --url https:\/\/reseller\.test\/C5/],
    ['for an unknown part', { name: 'Q9' }, /Q9 is not in docs\/parts\.intent\.json as a verifiable ref, component or alternate MPN/],
  ])('refuses %s and writes nothing', async (_name, extra, re) => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    const before = await recordText();
    const err = await accept(extra as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PartsError);
    expect((err as Error).message).toMatch(re);
    expect((err as Error).message).toMatch(/Nothing was written\.$/);
    expect(await recordText()).toBe(before);
  });

  it('refuses a mismatch already accepted', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    await accept();
    await expect(accept()).rejects.toThrow(/is already accepted \(acceptances\[0\]: datasheet p\.3: 25 V\)/);
  });

  it('refuses a reason that carries a credential, and writes nothing', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    const before = await recordText();
    await expect(accept({ reason: 'per sk-proj-abcdefghijklmnopqrstuvwxyz0123456789', secrets: () => [] })).rejects.toThrow(SecretRefusedError);
    expect(await recordText()).toBe(before);
  });

  it('accepts by an alternate\'s MPN', async () => {
    await writeManifest([C5('C5', { alternates: [{ manufacturer: 'Murata', mpn: 'GRM21BR61E106KA73L' }] })]);
    await run(new ScriptedFinder(() => ({ candidates: [] })));
    await withSupplier('voltage', 'GRM21BR61E106KA73L');
    const res = await accept({ name: 'GRM21BR61E106KA73L', source: 'lcsc', url: undefined });
    expect(res.acceptance).toMatchObject({ component: 'CL21A106KAYNNNE', alternate: 'GRM21BR61E106KA73L', source: 'lcsc' });
    expect(res.status).not.toBe('CONFLICT');
    expect((await gates()).errors).toEqual([]);
  });
});

describe('the record file stays one diff per part', () => {
  it('an acceptance leaves another part\'s record byte-identical', async () => {
    await writeManifest([C5(), R3()]);
    matchPage();
    badPage();
    serve('/shop.test/p/R3', fixture('distributor-resistor.html'));
    await run(new ScriptedFinder((input) => ({ candidates: input.mpn === 'RC0603FR-0710KL' ? r3Candidates : [...c5Candidates(SHOP), bad()] })));
    const r3Before = JSON.stringify((await record()).records.find((r) => r.component === 'RC0603FR-0710KL'));
    await accept();
    expect(JSON.stringify((await record()).records.find((r) => r.component === 'RC0603FR-0710KL'))).toBe(r3Before);
  });
});

describe('parts accept on the command line', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cli = (args: string[]) => execa('npx', ['tsx', 'src/cli.ts', '--repo', h.repo, ...args], { cwd: ROOT, reject: false, env: { ...process.env, NO_COLOR: '1' } });

  it('exits 2 and writes nothing without --reason or --source, and 0 when it records one', async () => {
    await writeManifest([C5()]);
    await webRun({ mismatch: true });
    const before = await recordText();
    const noReason = await cli(['parts', 'accept', 'C5', 'voltage', '--source', 'web', '--url', BAD]);
    expect([noReason.exitCode, noReason.stderr]).toEqual([2, expect.stringMatching(/needs --reason <text>/)]);
    const noSource = await cli(['parts', 'accept', 'C5', 'voltage', '--reason', 'x']);
    expect([noSource.exitCode, noSource.stderr]).toEqual([2, expect.stringMatching(/needs --source <id>/)]);
    const identity = await cli(['parts', 'accept', 'C5', 'mpn', '--source', 'web', '--url', BAD, '--reason', 'close enough']);
    expect(identity.exitCode).toBe(2);
    expect(await recordText()).toBe(before);
    const ok = await cli(['parts', 'accept', 'C5', 'voltage', '--source', 'web', '--url', BAD, '--reason', 'datasheet p.3: 25 V']);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toMatch(/accepted: C5 voltage is not "16V" as the web \(https:\/\/reseller\.test\/C5\) says \(datasheet p\.3: 25 V\)/);
    expect((await record()).acceptances).toHaveLength(1);
  }, 60_000);
});
