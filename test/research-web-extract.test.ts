/**
 * Page text (add-part-verification D21 step 4) and the one normalization a
 * quote and a page share (D21 step 6, D25).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeEntities, extractText, HTML_TEXT, htmlToText, normalizeQuoteText } from '../src/research/web/extract.js';

const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'web', name));

describe('html-text v1', () => {
  const text = htmlToText(fixture('distributor-mlcc.html').toString('utf8'));

  it('drops script, style, noscript, template and comments with their content', () => {
    for (const hidden of ['16V', '50V', '100V', '35V', '6.3V', '__STATE__', 'padding']) expect(text).not.toContain(hidden);
  });

  it('turns table cells and other blocks into lines and keeps the facts', () => {
    // NFKC writes the micro sign µ (U+00B5) as the Greek μ (U+03BC)
    expect(text.split('\n')).toEqual(expect.arrayContaining(['Capacitance', '10 \u03bcF', 'Tolerance', '±10%', 'Voltage - Rated', '25V', 'Package / Case', '0805 (2012 Metric)']));
  });

  it('joins inline elements without inventing spaces (R<sub>DS(ON)</sub> is RDS(ON))', () => {
    expect(htmlToText(fixture('mosfet-maker.html').toString('utf8'))).toContain('RDS(ON) (at VGS=4.5V)');
  });

  it('decodes named and numeric entities and leaves an unknown one as written', () => {
    expect(decodeEntities('&plusmn;10&#37; &micro;F &#x3A9; &deg;C &amp;amp; &bogus; &#0;x')).toBe('±10% µF Ω °C &amp; &bogus; x');
  });

  it('survives unclosed tags, attributes holding ">" and an unterminated comment', () => {
    expect(htmlToText('<p title="a > b">Tolerance <b>±1%</p><!-- never closed')).toBe('Tolerance ±1%');
  });

  it('is deterministic for the same bytes', () => {
    const a = extractText(fixture('distributor-mlcc.html'), 'text/html; charset=utf-8');
    const b = extractText(fixture('distributor-mlcc.html'), 'text/html; charset=utf-8');
    expect(a).toEqual(b);
    expect(a).toMatchObject({ ok: true, extractor: HTML_TEXT });
  });
});

describe('extractText by content type', () => {
  it('reads the charset from the header, then from <meta>, else UTF-8', () => {
    const cp1252 = Buffer.from('<p>Capacitance 10\xb5F</p>', 'latin1');
    expect(extractText(cp1252, 'text/html; charset=windows-1252')).toMatchObject({ ok: true, text: 'Capacitance 10\u03bcF' });
    const meta = Buffer.concat([Buffer.from('<meta charset="iso-8859-1"><p>'), Buffer.from('\xb110%', 'latin1'), Buffer.from('</p>')]);
    expect(extractText(meta, 'text/html')).toMatchObject({ ok: true, text: '±10%' });
    expect(extractText(Buffer.from('<p>10 µF</p>'), 'text/html')).toMatchObject({ ok: true, text: '10 \u03bcF' });
  });

  it('reads plain text and XHTML', () => {
    expect(extractText(fixture('inductor-maker.txt'), 'text/plain')).toMatchObject({ ok: true, extractor: { name: 'plain-text', version: 1 } });
    expect(extractText(Buffer.from('<html xmlns="http://www.w3.org/1999/xhtml"><p>x</p></html>'), 'application/xhtml+xml')).toMatchObject({ ok: true, text: 'x' });
  });

  it('a PDF is pdf-not-supported until the research extractor lands; anything else is unreadable', () => {
    expect(extractText(Buffer.from('%PDF-1.7'), 'application/pdf')).toMatchObject({ ok: false, reason: 'pdf-not-supported' });
    expect(extractText(Buffer.from('{}'), 'application/json')).toMatchObject({ ok: false, reason: 'unreadable' });
  });
});

describe('normalizeQuoteText', () => {
  it('removes ANSI escapes, control, zero-width and bidi characters, collapses whitespace, keeps case', () => {
    expect(normalizeQuoteText('\x1b[31mRated\x1b[0m\u200b  Voltage\u202e:\n\t25V\x07 ')).toBe('Rated Voltage: 25V');
    expect(normalizeQuoteText('\x1b]8;;https://evil\x07link\x1b]8;;\x07 X5R')).toBe('link X5R');
    expect(normalizeQuoteText('Voltage')).not.toBe(normalizeQuoteText('voltage'));
  });

  it('applies NFKC, so a full-width or ligature spelling matches the page', () => {
    expect(normalizeQuoteText('２５Ｖ')).toBe('25V');
  });
});
