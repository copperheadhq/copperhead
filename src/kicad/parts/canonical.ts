/**
 * Canonical bytes for a JSON document (RFC 8785) and their SHA-256 (change
 * add-structured-part-specs, design D19): the same content gives the same
 * hash whatever its key order or whitespace, so a CSV or a BOM.md can name
 * the manifest it came from.
 */

import { createHash } from 'node:crypto';

/** RFC 8785: no whitespace, keys in UTF-16 code unit order, numbers and strings as ECMAScript writes them. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // the default sort compares UTF-16 code units, which is the order the RFC asks for
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export const canonicalSha256 = (v: unknown): string => createHash('sha256').update(canonicalJson(v), 'utf8').digest('hex');
