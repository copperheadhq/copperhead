/**
 * Reading a part's own rows from a page (add-part-verification D21 step 6):
 * which label and value lines make a quote, and whose they are. The proof
 * rules themselves are in research-web-prove.test.ts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fieldOf, parseField, type PartCategory, type SpecValue } from '../src/kicad/parts/categories.js';
import { footprintCase } from '../src/kicad/parts/agree.js';
import { provePage } from '../src/research/web/page.js';
import type { WebTarget } from '../src/research/web/prove.js';

function target(category: PartCategory, mpn: string, manufacturer: string, specs: Record<string, string>, footprint?: string): WebTarget {
  const parsed: Record<string, SpecValue> = {};
  for (const [k, v] of Object.entries(specs)) {
    const r = parseField(fieldOf(category, k)!, v);
    if (!r.ok) throw new Error(`${k}: ${r.reason}`);
    parsed[k] = r.value;
  }
  return { component: mpn, category, mpn, manufacturer, specs: parsed, footprintCase: footprint ? footprintCase(footprint) : null };
}
const C5 = target('capacitor', 'CL21A106KAYNNNE', 'Samsung Electro-Mechanics', { technology: 'mlcc', capacitance: '10uF', voltage: '25V', tolerance: '±10%', dielectric: 'X5R' }, 'Capacitor_SMD:C_0805_2012Metric');
const R3 = target('resistor', 'RC0603FR-0710KL', 'Yageo', { type: 'general', resistance: '10k', tolerance: '±1%', power: '0.1W', composition: 'thick' }, 'Resistor_SMD:R_0603_1608Metric');

/** What a page proves for one field: its quote when there is a fact, else the reason. */
function read(t: WebTarget, field: string, html: string | Buffer): string {
  const { proofs } = provePage(t, [field], { url: 'https://x.test/', status: 200, contentType: 'text/html; charset=utf-8', body: Buffer.from(html), evidence: 'a'.repeat(64) });
  const p = proofs.find((x) => x.field === field)!;
  return p.result === 'unknown' ? p.reason! : `${p.result}: ${p.fact!.locator.quote}`;
}
const rows = (...cells: [string, string][]) => `<table>${cells.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join('')}</table>`;
const H1 = '<h1>CL21A106KAYNNNE</h1>';
const fixture = (n: string) => readFileSync(path.join(__dirname, 'fixtures', 'web', n));

describe('a row is a label and its value', () => {
  it('reads every field of a distributor table with no help from the finder', () => {
    const page = fixture('distributor-mlcc.html');
    expect(['package', 'capacitance', 'voltage', 'tolerance', 'dielectric'].map((f) => read(C5, f, page))).toEqual([
      'match: Package / Case 0805 (2012 Metric)',
      'match: Capacitance 10 \u03bcF', // NFKC turns the micro sign into mu
      'match: Voltage - Rated 25V',
      'match: Tolerance ±10%',
      'match: Temperature Coefficient X5R',
    ]);
  });

  it('reads the rows as LCSC writes them, below a link named "Alternative Parts"', () => {
    const page = `<title>RC0603FR-0710KL | YAGEO | LCSC</title><h1>YAGEO RC0603FR-0710KL</h1>${rows(['Alternative Parts', '5'])}<h2>Products Specifications</h2>${rows(['Type', 'Description'], ['Package', '0603'], ['Power(Watts)', '100mW'], ['Resistance', '10kΩ'], ['Type', 'Thick Film Resistor'], ['Tolerance', '±1%'])}<span>Show similar products ( 0 )</span>`;
    expect(['package', 'power', 'resistance', 'composition', 'tolerance'].map((f) => read(R3, f, page))).toEqual(['match: Package 0603', 'match: Power(Watts) 100mW', 'match: Resistance 10kΩ', 'match: Type Thick Film Resistor', 'match: Tolerance ±1%']);
  });

  it.each([
    ['one line, with a colon', `${H1}<p>Tolerance: ±10%</p>`, 'match: Tolerance: ±10%'],
    ['a label cell with a colon', H1 + rows(['Tolerance:', '±10%']), 'match: Tolerance: ±10%'],
    ['another value', H1 + rows(['Tolerance', '±20%']), 'mismatch: Tolerance ±20%'],
    ['prose', `${H1}<p>Tolerance is guaranteed to ±20% in most of our capacitors.</p>`, 'not-stated'],
    ['a value without its label', `${H1}<p>±10%</p>`, 'not-stated'],
    ['a label with no value', H1 + rows(['Tolerance', 'see datasheet'], ['Voltage Rating', '25V']), 'not-stated'],
    ['two values for the field', H1 + rows(['Tolerance', '±10%'], ['Tolerance', '±20%']), 'ambiguous'],
    ['a row of several parts', `${H1}<table><tr><td>Tolerance</td><td>±20%</td><td>±10%</td></tr></table>`, 'not-stated'],
  ])('%s', (_, page, want) => expect(read(C5, 'tolerance', page)).toBe(want));

  it('a qualifier that may change the meaning is not the label', () => {
    expect(read(C5, 'voltage', H1 + rows(['Voltage Rating (AC)', '16V']))).toBe('not-stated');
  });

  it('a conditioned field takes the row whose test conditions are the manifest\'s', () => {
    const q1 = target('transistor', 'AO3400A', 'Alpha & Omega Semiconductor', { type: 'n-mosfet', rdsOn: '48mΩ @ 2.5V' });
    expect(read(q1, 'rdsOn', fixture('mosfet-maker.html'))).toMatch(/^match: .*2\.5V.* 48 mΩ$/);
  });
});

describe('a row of another part is never read as this part\'s', () => {
  const other = rows(['Tolerance', '±20%']);
  it.each([
    ['under a "similar products" heading', `${H1}<h2>Similar products</h2><p>GRM1</p>${other}`],
    ['under a heading that names this part', `${H1}<h2>Alternatives to CL21A106KAYNNNE</h2>${other}`],
    ['under such a heading, after a sentence naming this part', `${H1}<h2>Related parts</h2><p>GRM1 replaces CL21A106KAYNNNE</p>${other}`],
    ['after a sibling\'s part number', `${H1}<p>CL21B105KBFNNNE</p>${other}`],
    ['after another maker\'s part number', `${H1}<p>GRM21BR61E106KA73L</p>${other}`],
    ['after a part number row naming another part', H1 + rows(['Mfr. Part #', 'ABC-1']) + other],
    ['before the page names this part', `${other}${H1}`],
    ['far from any mention of this part', `${H1}<p>${'filler text '.repeat(300)}</p>${other}`],
  ])('%s', (_, page) => expect(read(C5, 'tolerance', page)).toBe('not-stated'));

  it('this part\'s own title starts its rows again', () => {
    const page = `<title>CL21A106KAYNNNE</title><h2>Recently viewed</h2>${other.replace('20', '10')}<h1>Samsung Electro-Mechanics CL21A106KAYNNNE</h1>${rows(['Tolerance', '±10%'])}`;
    expect(read(C5, 'tolerance', page)).toBe('match: Tolerance ±10%');
  });

  it('another part\'s differing value elsewhere still makes the page undecided, not a mismatch', () => {
    expect(read(C5, 'tolerance', `${H1}${rows(['Tolerance', '±10%'])}<h2>Similar products</h2>${other}`)).toBe('ambiguous');
  });

  it('a family table and a list of search results prove nothing', () => {
    const grm = target('capacitor', 'GRM188R61E106KA73D', 'Murata', { voltage: '25V' });
    expect(read(grm, 'voltage', fixture('family-datasheet.html'))).toBe('ambiguous');
    expect(read(R3, 'resistance', fixture('search-results.html'))).toBe('ambiguous');
  });
});
