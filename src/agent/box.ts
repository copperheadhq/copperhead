/**
 * Box-drawing primitives for the bottom-docked REPL chrome: input box,
 * status bar, and notice callouts. All width math ignores SGR sequences so
 * colored segments never break padding or wrap accounting.
 */

import { copper, err, isColorEnabled, ruleDim, warn } from './theme.js';

const SGR = /\x1b\[[0-9;]*m/g;

/**
 * ASCII and the shell's own symbols, one cell each. History is re-measured on
 * every scroll step, so text like this skips the much slower segmenter.
 */
const NARROW = /^[\x20-\x7e\u00b7\u2013-\u2026\u2190-\u21ff\u2500-\u259f]*$/;

/** Visible width ignoring SGR color codes. */
export function visibleWidth(s: string): number {
  const plain = s.replace(SGR, '');
  if (NARROW.test(plain)) return plain.length;
  let width = 0;
  for (const g of graphemes(plain)) width += clusterWidth(g);
  return width;
}

const SEGMENTER = new Intl.Segmenter();

/** The user-perceived characters of `s`, so nothing is ever cut inside one. */
export function graphemes(s: string): string[] {
  return Array.from(SEGMENTER.segment(s), (g) => g.segment);
}

/** Combining marks, joiners, and variation selectors draw on the previous cell. */
const ZERO_WIDTH = /[\p{Mn}\p{Me}\u200b-\u200f\ufe00-\ufe0f]/u;
/** East Asian wide and fullwidth blocks, plus characters that default to emoji presentation. */
const DOUBLE_WIDTH =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u;

const PICTOGRAPH = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u;
/** Anything that makes a pictographic cluster draw as a two-cell emoji. */
const AS_EMOJI = /[\p{Emoji_Presentation}\ufe0f\u20e3]/u;

/**
 * Terminal cells one grapheme occupies. An emoji sequence (joined, skin tone,
 * flag, keycap) is a single two-cell glyph; anything else adds up its code points.
 */
function clusterWidth(g: string): number {
  if (PICTOGRAPH.test(g) && AS_EMOJI.test(g)) return 2;
  let width = 0;
  for (const ch of g) width += charWidth(ch);
  return width;
}

/** Terminal cells one code point occupies. */
function charWidth(ch: string): number {
  if (ZERO_WIDTH.test(ch)) return 0;
  return DOUBLE_WIDTH.test(ch) ? 2 : 1;
}

/** Inverse video (synthetic caret / hover); no-op when color is off. */
export function inverse(s: string): string {
  if (!isColorEnabled() || s === '') return s;
  return `\x1b[7m${s}\x1b[0m`;
}

/** A run of plain text with an optional style applied after slicing. */
export interface Span {
  text: string;
  paint?: (s: string) => string;
}

/**
 * Wrap styled spans into lines no wider than `width`. Styling is applied per
 * slice, so a span can be cut at a wrap boundary without leaking SGR state.
 */
export function wrapSpans(spans: Span[], width: number): string[] {
  const w = Math.max(1, width);
  const lines: string[] = [];
  let cur = '';
  let curLen = 0;
  for (const span of spans) {
    let take = '';
    const flush = (): void => {
      if (take) cur += span.paint ? span.paint(take) : take;
      take = '';
    };
    const breakLine = (): void => {
      flush();
      lines.push(cur);
      cur = '';
      curLen = 0;
    };
    for (const ch of graphemes(span.text)) {
      const cw = clusterWidth(ch);
      // a double-width character that does not fit moves down whole
      if (curLen > 0 && curLen + cw > w) breakLine();
      take += ch;
      curLen += cw;
      if (curLen >= w) breakLine();
    }
    flush();
  }
  if (cur !== '' || !lines.length) lines.push(cur);
  return lines;
}

/** Full-width horizontal rule (the input-area separators), #888888. */
export function rule(width: number): string {
  return ruleDim('─'.repeat(Math.max(1, width)));
}

type Piece = { sgr: string } | { text: string; width: number };

/** A painted line as SGR sequences and graphemes, in order. */
function pieces(s: string): Piece[] {
  return s.split(/(\x1b\[[0-9;]*m)/).flatMap((part, i): Piece[] => {
    if (i % 2) return [{ sgr: part }];
    if (NARROW.test(part)) return Array.from(part, (text) => ({ text, width: 1 }));
    return graphemes(part).map((text) => ({ text, width: clusterWidth(text) }));
  });
}

/** Truncate to a visible width, keeping SGR sequences intact and closed. */
export function truncateVisible(s: string, width: number): string {
  if (visibleWidth(s) <= width) return s;
  let out = '';
  let vis = 0;
  let hadSgr = false;
  for (const p of pieces(s)) {
    if (vis >= width) break;
    if ('sgr' in p) {
      out += p.sgr;
      hadSgr = true;
      continue;
    }
    if (vis + p.width > width) break;
    out += p.text;
    vis += p.width;
  }
  return out + (hadSgr ? '\x1b[0m' : '');
}

/** Wrap an already painted line, closing its styles at each break and reopening them after it. */
export function wrapVisible(s: string, width: number): string[] {
  const w = Math.max(1, width);
  if (visibleWidth(s) <= w) return [s];
  const lines: string[] = [];
  let cur = '';
  let vis = 0;
  let open = '';
  for (const p of pieces(s)) {
    if ('sgr' in p) {
      open = /^\x1b\[0?m$/.test(p.sgr) ? '' : open + p.sgr;
      cur += p.sgr;
      continue;
    }
    if (vis > 0 && vis + p.width > w) {
      lines.push(cur + (open ? '\x1b[0m' : ''));
      cur = open;
      vis = 0;
    }
    cur += p.text;
    vis += p.width;
  }
  lines.push(cur);
  return lines;
}

/** One status line with a left- and a right-justified half. */
export function statusBar(left: string, right: string, width: number): string {
  const w = Math.max(8, width);
  const l = visibleWidth(left);
  const r = visibleWidth(right);
  // Too narrow for both: the hints matter more than the meta.
  if (l + r + 2 > w) return truncateVisible(left, w);
  return left + ' '.repeat(w - l - r) + right;
}

/** Notice block: thin colored left bar + title + dim body (banner callouts). */
export function callout(kind: 'info' | 'warn' | 'err', title: string, body: string[]): string[] {
  const paintBar = kind === 'err' ? err : kind === 'warn' ? warn : copper;
  const bar = paintBar(' ▎');
  return [`${bar} ${paintBar(title)}`, ...body.map((b) => `${bar} ${b}`)];
}
