/**
 * What a page proves (add-part-verification D21 steps 5 to 9; part-verification
 * "The checker proves every candidate"). Pure: extracted text in, proof out.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fieldOf, parseField, type PartCategory, type SpecValue } from '../src/kicad/parts/categories.js';
import { footprintCase } from '../src/kicad/parts/agree.js';
import { extractText, htmlToText } from '../src/research/web/extract.js';
import { findMpn, proveCandidate, proveIdentity, readValue, type WebPage, type WebTarget } from '../src/research/web/prove.js';

function target(category: PartCategory, mpn: string, manufacturer: string | undefined, specs: Record<string, string>, footprint?: string, extra: Partial<WebTarget> = {}): WebTarget {
  const parsed: Record<string, SpecValue> = {};
  for (const [k, v] of Object.entries(specs)) {
    const r = parseField(fieldOf(category, k)!, v);
    if (!r.ok) throw new Error(`${k}: ${r.reason}`);
    parsed[k] = r.value;
  }
  return { component: mpn, category, mpn, ...(manufacturer ? { manufacturer } : {}), specs: parsed, footprintCase: footprint ? footprintCase(footprint) : null, ...extra };
}

function page(name: string, url = `https://parts.test/${name}`): WebPage {
  const body = readFileSync(path.join(__dirname, 'fixtures', 'web', name));
  const ex = extractText(body, name.endsWith('.txt') ? 'text/plain' : 'text/html; charset=utf-8');
  if (!ex.ok) throw new Error(ex.detail);
  return { url, text: ex.text, extractor: ex.extractor, evidence: 'a'.repeat(64) };
}
const inline = (html: string): WebPage => ({ url: 'https://parts.test/inline', text: htmlToText(html), extractor: { name: 'html-text', version: 1 }, evidence: 'b'.repeat(64) });

const C5 = target('capacitor', 'CL21A106KAYNNNE', 'Samsung Electro-Mechanics', { technology: 'mlcc', capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X5R' }, 'Capacitor_SMD:C_0805_2012Metric');
const mlcc = page('distributor-mlcc.html');
const cand = (field: string, quote: string, url = mlcc.url) => ({ field, url, quote });

describe('a distributor attribute table', () => {
  it.each([
    ['capacitance', 'Capacitance 10 µF', 10e-6],
    ['voltage', 'Voltage - Rated 25V', 25],
    ['tolerance', 'Tolerance ±10%', 10],
    ['dielectric', 'Temperature Coefficient X5R', 'X5R'],
  ])('proves %s', (field, quote, value) => {
    const p = proveCandidate(C5, cand(field, quote), mlcc);
    expect(p).toMatchObject({ field, result: 'match' });
    // NFKC (D21 step 6) writes the micro sign µ as the Greek μ, on the page and in the quote alike
    expect(p.fact).toMatchObject({ source: 'web', field, value, locator: { kind: 'text-quote', url: mlcc.url, quote: quote.normalize('NFKC'), extractor: { name: 'html-text', version: 1 } }, evidence: mlcc.evidence });
    expect(p.fact!.locator.offset).toBeGreaterThan(0);
  });

  it('records the quote at its offset in the normalized page text', () => {
    const p = proveCandidate(C5, cand('voltage', 'Voltage - Rated 25V'), mlcc);
    const text = mlcc.text.replace(/\s+/g, ' ');
    expect(text.slice(p.fact!.locator.offset, p.fact!.locator.offset + 19)).toBe('Voltage - Rated 25V');
  });

  it('a 25 V part the manifest calls 50 V is a mismatch, citing the page value', () => {
    const wrong = target('capacitor', 'CL21A106KAYNNNE', 'Samsung Electro-Mechanics', { technology: 'mlcc', capacitance: '10uF', voltage: '50V', tolerance: '±10%', dielectric: 'X5R' });
    const p = proveCandidate(wrong, cand('voltage', 'Voltage - Rated 25V'), mlcc);
    expect(p).toMatchObject({ result: 'mismatch', reason: '25V is less than 50V', fact: { raw: '25V', value: 25 } });
  });

  it('a part rated higher than the manifest says is a match (the atLeast rule of D13)', () => {
    const low = target('capacitor', 'CL21A106KAYNNNE', undefined, { technology: 'mlcc', capacitance: '10uF', voltage: '16V', tolerance: '±10%', dielectric: 'X5R' });
    expect(proveCandidate(low, cand('voltage', 'Voltage - Rated 25V'), mlcc).result).toBe('match');
  });

  it('a dielectric the page names differently is a mismatch through the substitution rule', () => {
    const x7r = target('capacitor', 'CL21A106KAYNNNE', undefined, { technology: 'mlcc', capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X7R' });
    expect(proveCandidate(x7r, cand('dielectric', 'Temperature Coefficient X5R'), mlcc)).toMatchObject({ result: 'mismatch' });
  });

  it('identity: the MPN and the maker are matches, each with its own quote', () => {
    const id = proveIdentity(C5, mlcc);
    expect(id.mpn).toMatchObject({ result: 'match', fact: { raw: 'CL21A106KAYNNNE', value: 'CL21A106KAYNNNE' } });
    expect(id.manufacturer).toMatchObject({ result: 'match', fact: { raw: 'Samsung Electro-Mechanics' } });
  });
});

describe('package (D6: chip passives only)', () => {
  it('matches the case the footprint gives', () => {
    expect(proveCandidate(C5, cand('package', 'Package / Case 0805 (2012 Metric)'), mlcc)).toMatchObject({ result: 'match', fact: { value: 'imperial:0805' } });
  });

  it('a page case other than the footprint case is a mismatch (spec scenario: 0603 footprint, 0805 part)', () => {
    const in0603 = { ...C5, footprintCase: footprintCase('Capacitor_SMD:C_0603_1608Metric') };
    expect(proveCandidate(in0603, cand('package', 'Package / Case 0805 (2012 Metric)'), mlcc)).toMatchObject({ result: 'mismatch', reason: expect.stringContaining('0603') });
  });

  it('is not checkable when the footprint gives no chip case', () => {
    const ic = { ...C5, footprintCase: footprintCase('Package_TO_SOT_SMD:SOT-23') };
    expect(proveCandidate(ic, cand('package', 'Package / Case 0805 (2012 Metric)'), mlcc)).toMatchObject({ result: 'unknown', reason: 'not-checkable' });
  });

  it('reads 1608 Metric as metric and compares it with the metric code', () => {
    const r = target('resistor', 'RC0603FR-0710KL', 'Yageo', { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, 'Resistor_SMD:R_0603_1608Metric');
    const p = proveCandidate(r, { field: 'package', url: 'https://parts.test/inline', quote: 'Case 1608 Metric' }, inline('<h1>RC0603FR-0710KL</h1><p>Case 1608 Metric</p>'));
    expect(p).toMatchObject({ result: 'match', fact: { value: 'metric:1608' } });
  });
});

describe('every proof step has its reason', () => {
  it('quote-not-found: text that is only in a script, a style, a comment or a noscript cannot be quoted', () => {
    for (const quote of ['Voltage - Rated 50V', 'Voltage - Rated 6.3V', 'Voltage - Rated 100V', 'Voltage - Rated 35V']) {
      expect(proveCandidate(C5, cand('voltage', quote), mlcc)).toMatchObject({ result: 'unknown', reason: 'quote-not-found' });
    }
  });

  it('quote-not-found: a quote the finder invented, an empty one, or one over 300 characters', () => {
    expect(proveCandidate(C5, cand('voltage', 'Rated Voltage: 25 V'), mlcc)).toMatchObject({ reason: 'quote-not-found' });
    expect(proveCandidate(C5, cand('voltage', '   '), mlcc)).toMatchObject({ reason: 'quote-not-found' });
    expect(proveCandidate(C5, cand('voltage', 'x'.repeat(301)), mlcc)).toMatchObject({ reason: 'quote-not-found' });
  });

  it('a quote with terminal escapes is normalized before matching and is stored clean', () => {
    const p = proveCandidate(C5, cand('voltage', 'Voltage - \x1b[1mRated\x1b[0m‮ 25V'), mlcc);
    expect(p.result).toBe('match');
    expect(p.fact!.locator.quote).toBe('Voltage - Rated 25V');
  });

  it('not-this-part: a page that does not name the MPN proves nothing (spec scenario)', () => {
    const q1 = target('transistor', 'AO3400A', 'Alpha & Omega Semiconductor', { type: 'n-mosfet', voltage: '30V', current: '5.7A', pinMap: '1=G,2=S,3=D', rdsOn: '32mΩ @ 4.5V', vgsTh: '1.45V @ 250uA' });
    const other = page('other-part.html');
    expect(proveCandidate(q1, { field: 'voltage', url: other.url, quote: 'Drain-Source Voltage 30V' }, other)).toMatchObject({ result: 'unknown', reason: 'not-this-part' });
    expect(proveIdentity(q1, other).mpn).toMatchObject({ result: 'unknown', reason: 'not-this-part' });
  });

  it('unlabelled: a quote that does not name the field, even with the right number', () => {
    expect(proveCandidate(C5, cand('voltage', 'Description: CAP CER 10µF 25V X5R 0805'), mlcc)).toMatchObject({ reason: 'unlabelled' });
  });

  it('unreadable: a label with no value of the field\'s kind', () => {
    expect(proveCandidate(C5, cand('capacitance', 'Capacitance'), mlcc)).toMatchObject({ reason: 'unreadable' });
  });

  it('ambiguous: two values of the field in one quote', () => {
    const p = inline('<h1>CL21A106KAYNNNE</h1><p>Voltage - Rated 25V or 50V</p>');
    expect(proveCandidate(C5, { field: 'voltage', url: p.url, quote: 'Voltage - Rated 25V or 50V' }, p)).toMatchObject({ reason: 'ambiguous' });
  });

  it('ambiguous: a family datasheet listing several voltages (spec scenario)', () => {
    const fam = page('family-datasheet.html');
    const t = target('capacitor', 'GRM188R61E106KA73D', 'Murata', { technology: 'mlcc', capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X5R' });
    const p = proveCandidate(t, { field: 'voltage', url: fam.url, quote: 'Rated Voltage 25V' }, fam);
    expect(p).toMatchObject({ result: 'unknown', reason: 'ambiguous' });
    expect(p.fact).toBeUndefined();
  });

  it('ambiguous: a search results page giving several resistances', () => {
    const res = page('search-results.html');
    const t = target('resistor', 'RC0603FR-0710KL', 'Yageo', { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' });
    expect(proveCandidate(t, { field: 'resistance', url: res.url, quote: 'Resistance 10 kOhms' }, res)).toMatchObject({ reason: 'ambiguous' });
  });

  it('not-checkable: lifecycle never, and a field with no label gives its reason', () => {
    expect(proveCandidate(C5, cand('lifecycle', 'Part Status Active'), mlcc)).toMatchObject({ reason: 'not-checkable' });
    const q1 = target('transistor', 'AO3400A', undefined, { type: 'n-mosfet', voltage: '30V', current: '5.7A', pinMap: '1=G,2=S,3=D', rdsOn: '32mΩ @ 4.5V', vgsTh: '1.45V @ 250uA' });
    const m = page('mosfet-maker.html');
    expect(proveCandidate(q1, { field: 'pinMap', url: m.url, quote: 'AO3400A' }, m)).toMatchObject({ reason: 'not-checkable', detail: expect.stringContaining('pin table') });
  });

  it('not-stated: the manifest does not state the field, and the proven fact is still kept', () => {
    const bare = target('capacitor', 'CL21A106KAYNNNE', undefined, { technology: 'mlcc', capacitance: '10uF' });
    expect(proveCandidate(bare, cand('voltage', 'Voltage - Rated 25V'), mlcc)).toMatchObject({ result: 'unknown', reason: 'not-stated', fact: { value: 25 } });
  });
});

describe('a resistor page', () => {
  const r1 = target('resistor', 'RC0603FR-0710KL', 'Yageo', { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, 'Resistor_SMD:R_0603_1608Metric');
  const res = page('distributor-resistor.html');
  it.each([
    ['resistance', 'Resistance 10 kOhms'],
    ['tolerance', 'Tolerance ±1%'],
    ['power', 'Power (Watts) 0.1W, 1/10W'],
    ['composition', 'Composition Thick Film'],
    ['package', 'Package / Case 0603 (1608 Metric)'],
  ])('proves %s', (field, quote) => {
    expect(proveCandidate(r1, { field, url: res.url, quote }, res)).toMatchObject({ result: 'match' });
  });

  it('matches the maker by its alias table spelling (YAGEO for Yageo)', () => {
    expect(proveIdentity(r1, res).manufacturer).toMatchObject({ result: 'match', fact: { raw: 'YAGEO' } });
  });
});

describe('conditioned ratings (a MOSFET, a TVS, an inductor)', () => {
  const q1 = target('transistor', 'AO3400A', 'Alpha & Omega Semiconductor', { type: 'n-mosfet', voltage: '30V', current: '5.7A', pinMap: '1=G,2=S,3=D', rdsOn: '32mΩ @ 4.5V', vgsTh: '1.45V @ 250uA' });
  const m = page('mosfet-maker.html');

  it('proves Rds(on) at its gate voltage; the 2.5 V row is a different measurement, not a second answer', () => {
    const p = proveCandidate(q1, { field: 'rdsOn', url: m.url, quote: 'RDS(ON) (at VGS=4.5V) 32 mΩ' }, m);
    expect(p).toMatchObject({ result: 'match', fact: { raw: '32 mΩ @ 4.5V', value: 0.032 } });
  });

  it('a manifest Rds(on) at another gate voltage is conditions-differ, never a match or a mismatch', () => {
    const at25 = { ...q1, specs: { ...q1.specs, rdsOn: parseField(fieldOf('transistor', 'rdsOn')!, '32mΩ @ 2.5V').ok ? (parseField(fieldOf('transistor', 'rdsOn')!, '32mΩ @ 2.5V') as { value: SpecValue }).value : q1.specs.rdsOn! } };
    expect(proveCandidate(at25, { field: 'rdsOn', url: m.url, quote: 'RDS(ON) (at VGS=4.5V) 32 mΩ' }, m)).toMatchObject({ result: 'unknown', reason: 'conditions-differ' });
  });

  it.each([
    ['vgsTh', 'Gate Threshold Voltage 1.45V @ 250µA'],
    ['current', 'Continuous Drain Current (at VGS=10V) 5.7A'],
    ['voltage', 'VDS (V) 30V'],
  ])('proves %s', (field, quote) => {
    expect(proveCandidate(q1, { field, url: m.url, quote }, m)).toMatchObject({ result: 'match' });
  });

  const d1 = target('diode', 'SMBJ5.0A', 'Littelfuse', { type: 'tvs', voltage: '5V', current: '65.2A', standoff: '5V', breakdown: '6.4V', clamp: '9.2V @ 65.2A', peakPower: '600W @ 10/1000us', polarity: 'uni' });
  const tvs = page('tvs-distributor.html');

  it('a clamp quote without its peak pulse current is not-stated (conditions must match)', () => {
    expect(proveCandidate(d1, { field: 'clamp', url: tvs.url, quote: 'Voltage - Clamping (Max) @ Ipp 9.2V' }, tvs)).toMatchObject({ result: 'unknown', reason: 'not-stated' });
  });

  it('a clamp quote with its current proves it', () => {
    expect(proveCandidate(d1, { field: 'clamp', url: tvs.url, quote: 'Max clamping voltage 9.2V @ 65.2A' }, tvs)).toMatchObject({ result: 'match' });
  });

  it.each([
    ['standoff', 'Voltage - Reverse Standoff (Typ) 5V'],
    ['breakdown', 'Voltage - Breakdown (Min) 6.4V'],
  ])('proves %s', (field, quote) => {
    expect(proveCandidate(d1, { field, url: tvs.url, quote }, tvs)).toMatchObject({ result: 'match' });
  });

  const l1 = target('inductor', 'SRN6045TA-100M', 'Bourns', { type: 'power', inductance: '10uH', current: '2.3A', isat: '3A @ 30%', dcr: '50mΩ', shielding: 'semi-shielded' });
  const ind = page('inductor-maker.txt');
  it.each([
    ['inductance', 'Inductance: 10 uH'],
    ['current', 'Rated current: 2.3 A'],
    ['isat', 'Saturation current: 3 A @ 30% drop'],
    ['dcr', 'DC resistance (DCR): 50 mOhm'],
    ['shielding', 'Shielding: Semi-Shielded'],
  ])('proves the inductor %s from a plain-text page', (field, quote) => {
    expect(proveCandidate(l1, { field, url: ind.url, quote }, ind)).toMatchObject({ result: 'match' });
  });
});

describe('identity is never a mismatch', () => {
  it('a page naming another maker gives not-stated for the maker, not a mismatch', () => {
    const p = inline('<h1>CL21A106KAYNNNE</h1><p>Cross reference: Murata Manufacturing</p>');
    expect(proveIdentity(C5, p).manufacturer).toMatchObject({ result: 'unknown', reason: 'not-stated' });
  });

  it('a short alias (TI) is too common to count', () => {
    const t = target('ic', 'LM358DR', 'Texas Instruments', {});
    expect(proveIdentity(t, inline('<h1>LM358DR</h1><p>TI</p>')).manufacturer).toMatchObject({ reason: 'not-stated' });
    expect(proveIdentity(t, inline('<h1>LM358DR</h1><p>National Semiconductor</p>')).manufacturer).toMatchObject({ result: 'match' });
  });

  it('a letter or digit after the MPN makes it another part; a packaging suffix after a dash does not', () => {
    expect(findMpn('AO3400AB in stock', 'AO3400A')).toBeNull();
    expect(findMpn('see AO3400A', 'AO3400')).toBeNull();
    expect(findMpn('AO3400A-HF reel', 'AO3400A')).toMatchObject({ at: 0 });
    expect(findMpn('order ao3400a now', 'AO3400A')).toMatchObject({ raw: 'ao3400a' });
  });
});

describe('readValue', () => {
  const field = (c: PartCategory, f: string) => fieldOf(c, f)!;
  it('needs the unit on a web value: a bare number is not a voltage', () => {
    expect(readValue(field('capacitor', 'voltage'), 'Voltage - Rated 25')).toMatchObject({ ok: false, reason: 'unreadable' });
  });

  it('reads page unit spellings (VDC, kOhms, mOhm) and fractions', () => {
    expect(readValue(field('capacitor', 'voltage'), 'Rated voltage 50 VDC')).toMatchObject({ ok: true, value: { value: 50 } });
    expect(readValue(field('resistor', 'resistance'), 'Resistance 4.7 kOhms')).toMatchObject({ ok: true, value: { value: 4700 } });
    expect(readValue(field('resistor', 'power'), 'Power 1/8W')).toMatchObject({ ok: true, value: { value: 0.125 } });
  });

  it('keeps milli and mega apart', () => {
    expect(readValue(field('inductor', 'dcr'), 'DCR 50 mOhm')).toMatchObject({ ok: true, value: { value: 0.05 } });
    expect(readValue(field('resistor', 'resistance'), 'Resistance 1 MOhm')).toMatchObject({ ok: true, value: { value: 1e6 } });
  });

  it('the same value written twice is one value', () => {
    expect(readValue(field('resistor', 'power'), 'Power 0.1W, 1/10W')).toMatchObject({ ok: true });
  });
});

describe('determinism', () => {
  it('the same page and candidate always give the same proof', () => {
    const c = cand('voltage', 'Voltage - Rated 25V');
    expect(proveCandidate(C5, c, mlcc)).toEqual(proveCandidate(C5, c, page('distributor-mlcc.html')));
  });
});
