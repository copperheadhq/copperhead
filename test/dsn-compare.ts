import { isList, parseSexp, type SexpNode } from '../src/kicad/sexp.js';

/**
 * Compares two Specctra DSN exports of one board by what copperhead's export
 * decides (structure, keepouts, net classes as rules, nets, placement), not by
 * the bytes KiCad writes for its own pad geometry. A byte-exact hash of the
 * recording broke on every KiCad patch release that touched pad rendering:
 * 10.0.9 stopped inflating round-rect pads by about half a micron, which moved
 * every padstack polygon vertex and renamed every round-rect padstack (#627).
 *
 * The rules, chosen so a real export regression still fails:
 * - The first line's path and `(host_version …)` are ignored, as in dsnHash.
 * - A padstack's polygon shape is compared by its bounding box, not vertex by
 *   vertex: how KiCad approximates a rounded corner is its business, the pad's
 *   extent is what the router keeps clear of.
 * - Two numbers match when equal, or when either has a fractional part and they
 *   are within DSN_TOLERANCE_UM. Integers (pin numbers, rule values, most
 *   coordinates) must match exactly, so `R1` vs `R2` or pin 1 vs 2 never pass.
 *   Numbers inside atoms (padstack names such as `…_140.533000_um_…`) follow
 *   the same rule.
 */

/** DSN coordinates are in µm (`(unit um)`); KiCad's drift between patch releases was under one. */
export const DSN_TOLERANCE_UM = 1;

const NUM = /-?\d+(?:\.\d+)?/g;

/** Parses a DSN, whose `(string_quote ")` declares the quote character with a bare `"`. */
function parseDsn(dsn: string): SexpNode[] {
  return parseSexp(dsn.replace(/\(string_quote\s+"\s*\)/, '(string_quote dq)'));
}

const tagOf = (n: SexpNode): string | null => (isList(n) && typeof n[0] === 'string' ? n[0] : null);

/** `(polygon LAYER WIDTH x y …)` reduced to `(polygon LAYER WIDTH bbox minX minY maxX maxY)`. */
function boundingBox(poly: SexpNode[]): SexpNode[] {
  const coords = poly.slice(3).map((n) => (typeof n === 'string' ? Number(n) : NaN));
  if (coords.length < 2 || coords.length % 2 !== 0 || coords.some(Number.isNaN)) return poly;
  const xs = coords.filter((_, i) => i % 2 === 0);
  const ys = coords.filter((_, i) => i % 2 === 1);
  const fmt = (v: number): string => String(Math.round(v * 1000) / 1000);
  return [...poly.slice(0, 3), 'bbox', fmt(Math.min(...xs)), fmt(Math.min(...ys)), fmt(Math.max(...xs)), fmt(Math.max(...ys))];
}

/** The DSN tree with what varies between KiCad builds (not between routing inputs) normalised away. */
function normalise(node: SexpNode, parents: string[] = []): SexpNode | null {
  if (!isList(node)) return node;
  const tag = tagOf(node);
  if (tag === 'host_version') return null;
  if (tag === 'polygon' && parents.at(-1) === 'shape' && parents.at(-2) === 'padstack') return boundingBox(node);
  const kids = node.map((c) => normalise(c, tag ? [...parents, tag] : parents)).filter((c): c is SexpNode => c !== null);
  if (tag === 'pcb' && parents.length === 0) kids[1] = 'board.dsn';
  return kids;
}

const hasFraction = (s: string): boolean => /\.\d*[1-9]/.test(s);

function numbersMatch(a: string, b: string): boolean {
  if (Number(a) === Number(b)) return true;
  if (!hasFraction(a) && !hasFraction(b)) return false;
  return Math.abs(Number(a) - Number(b)) <= DSN_TOLERANCE_UM;
}

function atomsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.replace(NUM, '#') !== b.replace(NUM, '#')) return false;
  const na = a.match(NUM) ?? [];
  const nb = b.match(NUM) ?? [];
  return na.length === nb.length && na.every((n, i) => numbersMatch(n, nb[i]!));
}

const show = (n: SexpNode): string => (isList(n) ? `(${tagOf(n) ?? '…'} …)` : JSON.stringify(n));

function compare(a: SexpNode, b: SexpNode, at: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  if (!isList(a) || !isList(b)) {
    if (isList(a) || isList(b) || !atomsMatch(a as string, b as string)) out.push(`${at}: ${show(a)} vs ${show(b)}`);
    return;
  }
  if (a.length !== b.length) out.push(`${at}: ${a.length} items vs ${b.length}`);
  const seen = new Map<string, number>();
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const t = tagOf(a[i]!);
    const n = t ? (seen.get(t) ?? 0) : i;
    if (t) seen.set(t, n + 1);
    compare(a[i]!, b[i]!, t ? `${at}/${t}[${n}]` : `${at}[${i}]`, out, limit);
  }
}

/**
 * Where two DSN exports differ in what copperhead's export controls; empty when
 * they describe the same routing input. Each entry names the path in the tree
 * (`pcb[0]/network[0]/class[0]/rule[0]/width[0][1]: "500" vs "450"`).
 */
export function dsnDifferences(actual: string, expected: string, limit = 20): string[] {
  const a = parseDsn(actual).map((n) => normalise(n)).filter((n): n is SexpNode => n !== null);
  const b = parseDsn(expected).map((n) => normalise(n)).filter((n): n is SexpNode => n !== null);
  const out: string[] = [];
  compare(a, b, '', out, limit);
  return out;
}
