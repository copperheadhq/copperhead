import { listEnd } from './spans.js';

/**
 * Why the text of a KiCad file cannot be the whole file, or undefined when
 * nothing is wrong. `parseSexp` is forgiving: it closes whatever is still open
 * when the text ends and keeps stray atoms, so a board cut off part way, one
 * that lost a closing parenthesis, or one with unresolved git conflict markers
 * reads as a smaller or doubled design. KiCad refuses all three, and so do the
 * readers that print or compare a board.
 */
export function damageOf(text: string): string | undefined {
  // Git writes seven characters, or more where .gitattributes sets conflict-marker-size.
  const marker = /^(?:<{7,}|>{7,})(?: |$)/m.exec(text);
  if (marker) return `unresolved merge conflict marker at line ${text.slice(0, marker.index).split('\n').length}`;
  try {
    // The root list opens at the first non-space character and must close.
    listEnd(text, text.search(/\S/));
  } catch {
    return 'unbalanced parentheses: the file is cut off or damaged';
  }
  return undefined;
}
