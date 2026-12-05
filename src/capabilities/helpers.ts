import path from 'node:path';
import { isKicadFile } from '../util/paths.js';
import { MANIFEST_FILENAME } from '../kicad/parts/manifest.js';
import type { RunContext } from '../agent/context.js';

export const str = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  if (typeof v !== 'string' || v === '') throw new Error(`missing required string arg "${key}"`);
  return v;
};

/**
 * A markdown-shaped arg: a string, or an array of strings joined with newlines.
 *
 * Models routinely emit a bullet list or checklist arg as a JSON array even when
 * the schema says `string` — prompt-driven and OpenAI-compatible providers both
 * do it. `str()` rejected that as a schema violation, so the model retried the
 * same array turn after turn and burned the stage's whole turn budget without
 * writing anything (observed: `create` wedged at spec-seed with 23 identical
 * `[propose_change] error: missing required string arg "what_changes"`).
 * Accepting the array is what the arg means anyway.
 *
 * @param args tool-call arguments
 * @param key arg name
 * @returns the joined text, never empty
 */
export const markdown = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  if (Array.isArray(v)) {
    const parts = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    if (parts.length !== v.length) {
      throw new Error(`arg "${key}" is an array but has non-string or empty entries; pass a markdown string or a non-empty array of strings`);
    }
    if (!parts.length) {
      throw new Error(`arg "${key}" is an empty array; pass a markdown string or a non-empty array of strings`);
    }
    return parts.join('\n');
  }
  if (typeof v === 'string' && v !== '') return v;
  throw new Error(`arg "${key}" must be a non-empty markdown string or array of strings (got ${v === undefined ? 'nothing' : typeof v})`);
};

// U+FFFD (the Unicode replacement character) is what a byte sequence becomes
// when UTF-8 decoding fails — most often a multibyte glyph (Ω, µ, ±, °) split
// across a streaming chunk boundary and decoded per-chunk upstream in the
// provider SDK (I2). It never appears in a legitimately authored PCB doc, so
// its presence in a content-bearing tool arg means the value arrived corrupted.
// Reject the call before it lands on disk so the model re-emits; the corruption
// is nondeterministic (it depends on where a chunk boundary fell), so the retry
// almost always comes through clean — far cheaper than shipping a mangled value
// like "5.1kΩ" → "5.1k�" into DECISIONS.md and only noticing on review.
const REPLACEMENT_CHAR = '�';
export function corruptionError(fields: Record<string, unknown>): string | null {
  const bad = Object.entries(fields)
    .filter(([, v]) => typeof v === 'string' && v.includes(REPLACEMENT_CHAR))
    .map(([k]) => k);
  if (!bad.length) return null;
  return `rejected: the ${bad.join(', ')} value contains U+FFFD (�), the replacement character that signals a UTF-8 decoding error — a special character (e.g. Ω, µ, ±, °) was likely mangled in transit. Re-send this exact call with the intended character written correctly, or spell it in ASCII (e.g. "ohm", "uF", "+/-", "deg").`;
}

export function markTouched(ctx: RunContext, rel: string): void {
  ctx.filesTouched.add(rel);
  if (isKicadFile(rel)) {
    ctx.ledger.onKicadEdit(rel);
    if (rel.endsWith('.kicad_sch')) ctx.lastErc = null;
    if (rel.endsWith('.kicad_pcb')) ctx.lastDrc = null;
  } else if (rel.endsWith('.md') || path.basename(rel) === MANIFEST_FILENAME) {
    // the parts manifest is a doc: BOM.md is rendered from it, so writing it
    // by any tool re-opens the drift gate until check_drift sees them agree
    ctx.ledger.onDocEdit(rel);
  }
}
