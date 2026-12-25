/**
 * Text from a fetched page (add-part-verification D21 step 4). Pure and
 * offline: `parts verify --offline` re-extracts stored pages with it, so the
 * same bytes and the same extractor version always give the same text.
 *
 * `html-text` version 1, for `text/html` and XHTML: drop `script`, `style`,
 * `noscript`, `template` and comments, turn block elements into line breaks,
 * drop the other tags, decode entities, NFKC, collapse whitespace. It is
 * deliberately simple: a page whose facts only appear after a script runs
 * gives no text, which the checker reads as no evidence, never as a pass.
 *
 * The extractor's name and version go into the policy digest (D8), so a better
 * extractor recomputes old records visibly instead of silently.
 */

export const HTML_TEXT = { name: 'html-text', version: 1 } as const;
export const PLAIN_TEXT = { name: 'plain-text', version: 1 } as const;

export type ExtractorId = { name: string; version: number };

export type Extracted =
  | { ok: true; text: string; extractor: ExtractorId }
  | { ok: false; reason: 'pdf-not-supported' | 'unreadable'; detail: string };

/** Elements whose content is never page text. */
const DROPPED = ['script', 'style', 'noscript', 'template'];

/** Elements that start a new line where they open or close. */
const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'option', 'p', 'pre',
  'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'title', 'tr', 'ul', 'body', 'head', 'html', 'label', 'legend',
]);

/** The named entities a parts page uses; an unknown one is left as written. */
const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  plusmn: '±', micro: 'µ', mu: 'μ', deg: '°', ohm: 'Ω', Omega: 'Ω', omega: 'ω', times: '×', divide: '÷', middot: '·',
  ndash: '–', mdash: '—', minus: '−', hellip: '…', sup1: '¹', sup2: '²', sup3: '³', frac12: '½', frac14: '¼', frac34: '¾',
  le: '≤', ge: '≥', asymp: '≈', ne: '≠', copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', bull: '•', permil: '‰', alpha: 'α', beta: 'β', Delta: 'Δ', delta: 'δ', theta: 'θ', lambda: 'λ', pi: 'π',
  sigma: 'σ', tau: 'τ', phi: 'φ',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      // NUL, surrogates and out-of-range code points are not text
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return Object.hasOwn(ENTITIES, body) ? ENTITIES[body]! : whole;
  });
}

/** The charset a Content-Type or a `<meta>` names, or null. */
function charsetOf(contentType: string, head: string): string | null {
  const fromHeader = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1];
  return fromMeta ? fromMeta.toLowerCase() : null;
}

function decode(body: Uint8Array, charset: string | null): string {
  const label = charset ?? 'utf-8';
  try {
    return new TextDecoder(label, { fatal: false }).decode(body);
  } catch {
    // an unknown label: UTF-8 is what nearly every page is
    return new TextDecoder('utf-8', { fatal: false }).decode(body);
  }
}

/** Collapse whitespace inside lines and blank lines between them. */
function tidy(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[^\S\n]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

/** html-text v1: page text from HTML, block elements as line breaks. */
export function htmlToText(html: string): string {
  let s = html.replace(/<!--[\s\S]*?(-->|$)/g, ' ');
  for (const tag of DROPPED) s = s.replace(new RegExp(`<${tag}\\b[\\s\\S]*?(</${tag}\\s*>|$)`, 'gi'), ' ');
  s = s.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ').replace(/<![^>]*>/g, ' ').replace(/<\?[\s\S]*?\?>/g, ' ');
  s = s.replace(/<\/?([A-Za-z][A-Za-z0-9-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g, (_m, name: string) => (BLOCK.has(name.toLowerCase()) ? '\n' : ''));
  return tidy(decodeEntities(s));
}

/**
 * Text from a stored body, by its content type. PDF waits for
 * add-part-research-tools' extractor (that change adds the dependency, not
 * this one), so until then a PDF is `pdf-not-supported`, never guessed at.
 */
export function extractText(body: Uint8Array, contentType: string): Extracted {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (type === 'application/pdf') return { ok: false, reason: 'pdf-not-supported', detail: 'PDF text extraction arrives with add-part-research-tools' };
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    const head = new TextDecoder('latin1').decode(body.subarray(0, 2048));
    return { ok: true, text: htmlToText(decode(body, charsetOf(contentType, head))), extractor: { ...HTML_TEXT } };
  }
  if (type === 'text/plain') return { ok: true, text: tidy(decode(body, charsetOf(contentType, ''))), extractor: { ...PLAIN_TEXT } };
  return { ok: false, reason: 'unreadable', detail: `content type ${type || '(none)'} has no text extractor` };
}

/**
 * The one normalization a quote and a page share before they are compared,
 * printed or committed (D21 step 6, D25): NFKC; ANSI escape sequences,
 * control characters, zero-width characters and bidirectional overrides
 * removed; whitespace collapsed to single spaces. Case is kept: a quote must
 * be the page's own words.
 */
export function normalizeQuoteText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI sequences
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '') // OSC sequences
    .replace(/[​-‏‪-‮⁠-⁩؜﻿]/g, '')
    .replace(/[\t\n\r\f\v]/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
