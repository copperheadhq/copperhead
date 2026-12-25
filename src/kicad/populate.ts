import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSexp, children, child, isList, type SexpNode } from './sexp.js';
import { childSpans, listEnd, type Span } from './spans.js';
import { exportNetlist, kicadLoadError } from './cli.js';
import { uuidv5 } from '../util/uuid.js';
import { boardVersion } from './zones.js';
import {
  FootprintResolver,
  formatPadMismatch,
  missingFootprints,
  padNumbers,
  type MissingFootprint,
  type PadMismatch,
} from './footprints.js';

/**
 * Board populate for the layout-draft stage (#314): the deterministic step
 * between a verified schematic and an agent that places parts. It reads the
 * schematic's KiCad netlist, resolves every part's exact footprint, copies
 * each `.kicad_mod` onto the board with anchored text edits (refdes, value,
 * uuid, position, schematic link, pad nets — never regenerated geometry),
 * packs them on a grid inside the outline, and writes the board only after
 * KiCad loads the result. Any unresolved part aborts before a byte is written.
 *
 * The s-expression parser stays read-only (SPEC §1.3): it is used to read the
 * netlist, board, and footprint bounds; every write is a splice of original
 * source text.
 */

export interface NetlistPart {
  ref: string;
  value: string;
  footprint: string;
  /** Schematic symbol path, `/<sheet uuids…>/<symbol uuid>`. */
  path: string;
  sheetname: string;
  sheetfile: string;
}

export interface Netlist {
  parts: NetlistPart[];
  /** net name → [ref, pin] endpoints. */
  nets: Map<string, [string, string][]>;
}

const atom = (node: SexpNode[] | undefined, idx: number): string | undefined => {
  const v = node?.[idx];
  return typeof v === 'string' ? v : undefined;
};

// Orderings that decide net codes and placement must not follow the process
// locale, or two machines would write different boards from one schematic
// (AC-15.37): a fixed collation for refdes and pad numbers, code units for
// net names.
const collator = new Intl.Collator('en', { numeric: true });
const byRef = (a: string, b: string): number => collator.compare(a, b);
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Board-bound parts and nets from a kicadsexpr netlist. */
export function parseNetlist(text: string): Netlist {
  const root = parseSexp(text)[0];
  const parts: NetlistPart[] = [];
  const nets = new Map<string, [string, string][]>();
  if (!root || !isList(root)) return { parts, nets };
  for (const comp of children(child(root, 'components') ?? [], 'comp')) {
    const ref = atom(child(comp, 'ref'), 1) ?? '';
    // power flags and other virtual symbols carry `#` refs and never reach a board
    if (!ref || ref.startsWith('#')) continue;
    const props = new Map<string, string>();
    for (const p of children(comp, 'property')) {
      const name = atom(child(p, 'name'), 1);
      if (name) props.set(name, atom(child(p, 'value'), 1) ?? '');
    }
    if (props.has('exclude_from_board')) continue;
    const sheetTstamps = atom(child(child(comp, 'sheetpath') ?? [], 'tstamps'), 1) ?? '/';
    const tstamp = atom(child(comp, 'tstamps'), 1) ?? atom(child(comp, 'tstamp'), 1) ?? '';
    parts.push({
      ref,
      value: atom(child(comp, 'value'), 1) ?? '',
      footprint: atom(child(comp, 'footprint'), 1) ?? '',
      path: `${sheetTstamps.endsWith('/') ? sheetTstamps : sheetTstamps + '/'}${tstamp}`,
      sheetname: props.get('Sheetname') ?? '',
      sheetfile: props.get('Sheetfile') ?? '',
    });
  }
  const boardRefs = new Set(parts.map((p) => p.ref));
  for (const net of children(child(root, 'nets') ?? [], 'net')) {
    const name = atom(child(net, 'name'), 1);
    if (!name) continue;
    const nodes: [string, string][] = [];
    for (const n of children(net, 'node')) {
      const ref = atom(child(n, 'ref'), 1);
      const pin = atom(child(n, 'pin'), 1);
      if (ref && pin && boardRefs.has(ref)) nodes.push([ref, pin]);
    }
    if (nodes.length) nets.set(name, nodes);
  }
  parts.sort((a, b) => byRef(a.ref, b.ref));
  return { parts, nets };
}

/** A point turned by `deg` as KiCad turns a footprint: Y down, positive is counterclockwise on screen. */
function rotate(x: number, y: number, deg: number): [number, number] {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [x * c + y * s, -x * s + y * c];
}

/** KiCad's own resolution (1 nm): a coarser zone point reads as an edited zone. */
const nm = (n: number): string => String(Math.round(n * 1e6) / 1e6);

/**
 * A board stores a footprint's own zones (an ESP32 module's antenna keepout)
 * in board coordinates, unlike its pads and graphics, so they must move with
 * the part: every point p becomes `to + rotate(p - from, delta)`. Left at the
 * library's origin, the zone makes KiCad report the footprint as modified.
 */
function moveZonePoints(zoneText: string, from: { x: number; y: number }, to: { x: number; y: number }, delta: number): string {
  return zoneText.replace(/\((xy|start|mid|end)\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g, (_, k: string, xs: string, ys: string) => {
    const [rx, ry] = rotate(Number(xs) - from.x, Number(ys) - from.y, delta);
    return `(${k} ${nm(to.x + rx)} ${nm(to.y + ry)})`;
  });
}

const q = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
const num = (n: number): string => String(Math.round(n * 1e4) / 1e4);

interface Edit {
  start: number;
  end: number;
  text: string;
}

const applyEdits = (text: string, edits: Edit[]): string => {
  let out = text;
  // at one offset the replacement applies first, so an insertion there lands before it
  for (const e of edits.sort((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
};

// ---- footprint geometry -----------------------------------------------------

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Everything the footprint draws: pads, graphics on every layer (courtyard
 * included), and visible silkscreen text sized by the instance's own refdes
 * and value, so a packed neighbour or the board edge never clips its silk.
 */
export function footprintBounds(modText: string, labels: { ref?: string; value?: string } = {}): Bounds {
  const root = parseSexp(modText)[0];
  const all: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const grow = (b: Bounds, x: number, y: number): void => {
    b.minX = Math.min(b.minX, x);
    b.minY = Math.min(b.minY, y);
    b.maxX = Math.max(b.maxX, x);
    b.maxY = Math.max(b.maxY, y);
  };
  const xy = (n: SexpNode[] | undefined): [number, number] | null =>
    n ? [parseFloat(atom(n, 1) ?? 'NaN'), parseFloat(atom(n, 2) ?? 'NaN')] : null;
  if (!root || !isList(root)) return { minX: -1, minY: -1, maxX: 1, maxY: 1 };
  for (const item of root) {
    if (!isList(item)) continue;
    const tag = item[0];
    if (tag === 'pad') {
      const at = xy(child(item, 'at'));
      const size = xy(child(item, 'size'));
      if (!at || !size) continue;
      const r = Math.max(size[0], size[1]) / 2; // rotation-safe
      grow(all, at[0] - r, at[1] - r);
      grow(all, at[0] + r, at[1] + r);
      continue;
    }
    if (tag === 'property' || tag === 'fp_text') {
      const hidden = atom(child(item, 'hide'), 1) === 'yes' || item.includes('hide') || child(child(item, 'effects') ?? [], 'hide');
      const at = xy(child(item, 'at'));
      const size = xy(child(child(child(item, 'effects') ?? [], 'font') ?? [], 'size'));
      const layer = atom(child(item, 'layer'), 1) ?? '';
      const kind = (atom(item, 1) ?? '').toLowerCase();
      const label = kind === 'reference' ? (labels.ref ?? atom(item, 2)) : kind === 'value' ? (labels.value ?? atom(item, 2)) : atom(item, 2);
      if (hidden || !at || !size || !label || !layer.endsWith('.SilkS')) continue;
      // a rough box: KiCad's stroke font is about 0.8 x height per glyph
      const half = { w: (label.length * size[0] * 0.8) / 2, h: size[1] / 2 };
      grow(all, at[0] - half.w, at[1] - half.h);
      grow(all, at[0] + half.w, at[1] + half.h);
      continue;
    }
    if (typeof tag !== 'string' || !/^fp_(line|rect|circle|arc|poly)$/.test(tag)) continue;
    const pts: [number, number][] = [];
    for (const k of ['start', 'mid', 'end']) {
      const p = xy(child(item, k));
      if (p) pts.push(p);
    }
    for (const p of children(child(item, 'pts') ?? [], 'xy')) {
      const v = xy(p);
      if (v) pts.push(v);
    }
    const center = xy(child(item, 'center'));
    if (tag === 'fp_circle' && center && pts[0]) {
      const r = Math.hypot(pts[0][0] - center[0], pts[0][1] - center[1]);
      pts.push([center[0] - r, center[1] - r], [center[0] + r, center[1] + r]);
    }
    for (const [x, y] of pts) if (Number.isFinite(x) && Number.isFinite(y)) grow(all, x, y);
  }
  return Number.isFinite(all.minX) ? all : { minX: -1, minY: -1, maxX: 1, maxY: 1 };
}

// ---- instantiation ----------------------------------------------------------

export interface Instance {
  fpId: string;
  ref: string;
  value: string;
  uuid: string;
  at: { x: number; y: number };
  path: string;
  sheetname: string;
  sheetfile: string;
  /** pad number → [net code, net name] */
  padNet: (pad: string) => [number, string] | undefined;
  /** The board's file format version (`(version 20240108)`); 0 or absent: unknown, nothing is dropped. */
  boardVersion?: number;
}

/**
 * Footprint settings a newer KiCad writes into every library footprint, with
 * the first board format that reads them. At their default value they say
 * nothing, so a board in an older format drops them: kept, a KiCad 10 library
 * footprint makes a board labelled KiCad 8 that KiCad 9 cannot open (0.15.0
 * test report, bug 12). A non-default value is kept, since dropping it would
 * change the part.
 */
const NEWER_FOOTPRINT_DEFAULTS: { tag: string; value: string; since: number }[] = [
  { tag: 'embedded_fonts', value: 'no', since: 20241229 }, // KiCad 9
  { tag: 'duplicate_pad_numbers_are_jumpers', value: 'no', since: 20260206 }, // KiCad 10
];

function unreadableDefault(tag: string, text: string, boardVersion: number | undefined): boolean {
  if (!boardVersion) return false;
  const known = NEWER_FOOTPRINT_DEFAULTS.find((d) => d.tag === tag);
  return !!known && boardVersion < known.since && new RegExp(`^\\(${tag}\\s+${known.value}\\s*\\)$`).test(text);
}

/**
 * A library `.kicad_mod` as a board footprint. Library-only header lines
 * (version, generator) are dropped; the id, refdes, value, uuid, placement,
 * schematic link, and pad nets are spliced into the original text. Pad and
 * graphic geometry is carried over byte-for-byte.
 */
export function instantiateFootprint(modText: string, inst: Instance): string {
  // KiCad 5 libraries (still common in vendor downloads) open with `(module`;
  // the head is rewritten either way, and KiCad's load probe vets the rest
  const open = /\((?:footprint|module)[\s"]/.exec(modText)?.index ?? -1;
  if (open < 0) throw new Error(`${inst.fpId}: not a footprint file`);
  const parts: string[] = [`(footprint ${q(inst.fpId)}`];
  let placed = false;
  const placement = [
    `(uuid ${q(inst.uuid)})`,
    `(at ${num(inst.at.x)} ${num(inst.at.y)})`,
  ];
  for (const s of childSpans(modText, open)) {
    let t = modText.slice(s.start, s.end);
    // library-only header lines, and the KiCad 5 edit timestamps (`tedit`,
    // `tstamp`) a board no longer carries
    if (['version', 'generator', 'generator_version', 'uuid', 'at', 'tedit', 'tstamp'].includes(s.tag)) continue;
    // a newer library's default-valued setting the board's format cannot read
    if (unreadableDefault(s.tag, t, inst.boardVersion)) continue;
    // Object ids inside the footprint (pads, graphics, zones; about a fifth of
    // the stock library carries them) must be unique on the board, and two
    // instances of one footprint would otherwise share every one. KiCad gives
    // a placed footprint fresh ids; these are derived from the instance's own
    // uuid and the library's id, so a re-populate still writes the same bytes.
    t = t
      .replace(/\(uuid\s+"([^"]+)"\)/g, (_, id: string) => `(uuid ${q(uuidv5(`${inst.uuid}/${id}`))})`)
      .replace(/\(tstamp\s+"?([0-9A-Fa-f-]+)"?\)/g, (_, id: string) => `(tstamp ${uuidv5(`${inst.uuid}/${id}`)})`);
    if (s.tag === 'property' || s.tag === 'fp_text') {
      // a KiCad 5 library writes the refdes and value unquoted (`REF**`)
      const token = '(?:"(?:[^"\\\\]|\\\\.)*"|[^\\s()"]+)';
      t = t
        .replace(new RegExp(`^\\(property\\s+"Reference"\\s+${token}`), `(property "Reference" ${q(inst.ref)}`)
        .replace(new RegExp(`^\\(property\\s+"Value"\\s+${token}`), `(property "Value" ${q(inst.value)}`)
        .replace(new RegExp(`^\\(fp_text\\s+reference\\s+${token}`), `(fp_text reference ${q(inst.ref)}`)
        .replace(new RegExp(`^\\(fp_text\\s+value\\s+${token}`), `(fp_text value ${q(inst.value)}`);
    } else if (s.tag === 'zone') {
      t = moveZonePoints(t, { x: 0, y: 0 }, inst.at, 0);
    } else if (s.tag === 'pad') {
      const pad = /^\(pad\s+"((?:[^"\\]|\\.)*)"/.exec(t)?.[1] ?? /^\(pad\s+([^\s()"]+)/.exec(t)?.[1] ?? '';
      const net = pad ? inst.padNet(pad) : undefined;
      if (net) {
        const close = t.lastIndexOf(')');
        t = `${t.slice(0, close).replace(/\s*$/, '')}\n\t\t(net ${net[0]} ${q(net[1])})\n\t)`;
      }
    }
    parts.push(t);
    if (s.tag === 'layer' && !placed) {
      parts.push(...placement);
      placed = true;
    }
  }
  if (!placed) parts.splice(1, 0, ...placement);
  parts.push(`(path ${q(inst.path)})`, `(sheetname ${q(inst.sheetname || '/')})`, `(sheetfile ${q(inst.sheetfile)})`);
  // library layout (children one tab in), then one more level as a board child
  const block = `${parts[0]}\n\t${parts.slice(1).join('\n\t')}\n)`;
  return block
    .split('\n')
    .map((l) => `\t${l}`)
    .join('\n');
}

// ---- the board --------------------------------------------------------------

/** Shelf-pack boxes into rows no wider than `width`; origins of each box. */
export function shelfPack(boxes: { w: number; h: number }[], width: number, gap: number): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const b of boxes) {
    if (x > 0 && x + b.w > width) {
      y += rowH + gap;
      x = 0;
      rowH = 0;
    }
    out.push({ x, y });
    x += b.w + gap;
    rowH = Math.max(rowH, b.h);
  }
  return out;
}

export interface PopulateResult {
  placed: { ref: string; footprint: string }[];
  nets: number;
  outline: { width: number; height: number; grown: boolean };
  /** True when the board already held exactly these footprints (no write). */
  unchanged: boolean;
}

export class PadMismatchError extends Error {
  constructor(readonly mismatches: PadMismatch[]) {
    super(
      `the schematic connects pins its footprints have no pad for, so those nets would vanish from the board:\n` +
        mismatches.map((m) => `  ${formatPadMismatch(m)}`).join('\n') +
        `\nFix the schematic (a symbol whose pin numbers match the footprint's pads, or the matching footprint in BOM.md and the intent), then re-run.`,
    );
  }
}

export class MissingFootprintsError extends Error {
  constructor(
    readonly missing: MissingFootprint[],
    readonly searched: string[],
  ) {
    super(`${missing.length} footprint(s) not installed: ${missing.map((m) => `${m.ref} ${m.footprint || '(none)'}`).join(', ')}`);
  }
}

/** (ref, footprint id) pairs of the footprints already on a board. */
export function boardFootprints(boardText: string): { ref: string; footprint: string }[] {
  const root = parseSexp(boardText)[0];
  if (!root || !isList(root)) return [];
  const out: { ref: string; footprint: string }[] = [];
  for (const fp of children(root, 'footprint')) {
    let ref = '';
    for (const p of children(fp, 'property')) if (atom(p, 1) === 'Reference') ref = atom(p, 2) ?? '';
    if (!ref) for (const t of children(fp, 'fp_text')) if (atom(t, 1) === 'reference') ref = atom(t, 2) ?? '';
    out.push({ ref, footprint: atom(fp, 1) ?? '' });
  }
  return out;
}

/** Every numbered pad on a board with its net name ('' for a pad on no net). */
export function boardPads(boardText: string): { ref: string; pad: string; net: string }[] {
  const root = parseSexp(boardText)[0];
  if (!root || !isList(root)) return [];
  const out: { ref: string; pad: string; net: string }[] = [];
  for (const fp of children(root, 'footprint')) {
    let ref = '';
    for (const p of children(fp, 'property')) if (atom(p, 1) === 'Reference') ref = atom(p, 2) ?? '';
    if (!ref) for (const t of children(fp, 'fp_text')) if (atom(t, 1) === 'reference') ref = atom(t, 2) ?? '';
    for (const pad of children(fp, 'pad')) {
      const n = atom(pad, 1);
      if (!n) continue;
      // `(net 3 "GND")`, or `(net "GND")` where a board omits net codes
      const net = child(pad, 'net');
      out.push({ ref, pad: n, net: (net && net.length >= 3 ? atom(net, 2) : atom(net, 1)) ?? '' });
    }
  }
  return out;
}

/**
 * Pads of the schematic's parts whose board net differs from the schematic
 * netlist (AC-15.38): a renamed or reassigned pad net, or a board populated
 * before the schematic was rewired. Each reads "R1.2 (VCC, schematic GND)".
 */
export function padNetMismatches(boardText: string, netlist: Netlist): string[] {
  const want = new Map<string, string>();
  for (const [name, nodes] of netlist.nets) for (const [ref, pin] of nodes) want.set(`${ref}\0${pin}`, name);
  const refs = new Set(netlist.parts.map((p) => p.ref));
  const out = new Set<string>();
  for (const p of boardPads(boardText)) {
    if (!refs.has(p.ref)) continue;
    const w = want.get(`${p.ref}\0${p.pad}`) ?? '';
    if (p.net !== w) out.add(`${p.ref}.${p.pad} (${p.net || 'no net'}, schematic ${w || 'no net'})`);
  }
  return [...out];
}

/** Do the board's (ref, footprint) pairs equal the netlist parts', exactly? */
export function boardMatchesNetlist(
  onBoard: { ref: string; footprint: string }[],
  parts: { ref: string; footprint: string }[],
): { ok: boolean; missing: string[]; extra: string[]; changed: string[] } {
  const want = new Map(parts.map((p) => [p.ref, p.footprint]));
  const have = new Map<string, string>();
  const extra: string[] = [];
  for (const f of onBoard) {
    if (!want.has(f.ref) || have.has(f.ref)) extra.push(f.ref || '(no ref)');
    else have.set(f.ref, f.footprint);
  }
  const missing = [...want.keys()].filter((r) => !have.has(r));
  const changed = [...have].filter(([r, fp]) => want.get(r) !== fp).map(([r, fp]) => `${r} (${fp}, schematic ${want.get(r)})`);
  return { ok: !missing.length && !extra.length && !changed.length, missing, extra, changed };
}

interface OutlineRect {
  start: number;
  end: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The board's outline when it is a single Edge.Cuts gr_rect (the scaffold's shape). */
function outlineRect(boardText: string, open: number): OutlineRect | null {
  const rects = childSpans(boardText, open).filter((s) => {
    if (s.tag !== 'gr_rect') return false;
    return /\(layer\s+"?Edge\.Cuts"?\)/.test(boardText.slice(s.start, s.end));
  });
  const edges = childSpans(boardText, open).filter(
    (s) => /^gr_(line|arc|circle|poly)$/.test(s.tag) && /\(layer\s+"?Edge\.Cuts"?\)/.test(boardText.slice(s.start, s.end)),
  );
  if (rects.length !== 1 || edges.length) return null;
  const t = boardText.slice(rects[0]!.start, rects[0]!.end);
  const s = /\(start\s+([-\d.]+)\s+([-\d.]+)\)/.exec(t);
  const e = /\(end\s+([-\d.]+)\s+([-\d.]+)\)/.exec(t);
  if (!s || !e) return null;
  const [a, b, c, d] = [s[1], s[2], e[1], e[2]].map(Number) as [number, number, number, number];
  return { start: rects[0]!.start, end: rects[0]!.end, x1: Math.min(a, c), y1: Math.min(b, d), x2: Math.max(a, c), y2: Math.max(b, d) };
}

/**
 * The box around every Edge.Cuts item, for an outline populate cannot resize
 * (rounded corners, mounting-hole cutouts, a polygon). Null without one.
 */
function outlineBox(boardText: string, open: number): Bounds | null {
  const b: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const s of childSpans(boardText, open)) {
    if (!/^gr_(line|arc|circle|poly|rect)$/.test(s.tag)) continue;
    const t = boardText.slice(s.start, s.end);
    if (!/\(layer\s+"?Edge\.Cuts"?\)/.test(t)) continue;
    const pts = [...t.matchAll(/\((start|mid|end|center|xy)\s+([-\d.]+)\s+([-\d.]+)\)/g)].map((m) => ({
      k: m[1],
      x: Number(m[2]),
      y: Number(m[3]),
    }));
    const center = pts.find((p) => p.k === 'center');
    const end = pts.find((p) => p.k === 'end');
    if (s.tag === 'gr_circle' && center && end) {
      const r = Math.hypot(end.x - center.x, end.y - center.y);
      pts.push({ k: 'r', x: center.x - r, y: center.y - r }, { k: 'r', x: center.x + r, y: center.y + r });
    }
    for (const p of pts) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      b.minX = Math.min(b.minX, p.x);
      b.minY = Math.min(b.minY, p.y);
      b.maxX = Math.max(b.maxX, p.x);
      b.maxY = Math.max(b.maxY, p.y);
    }
  }
  return Number.isFinite(b.minX) ? b : null;
}

type Segment = [number, number, number, number];

/**
 * One Edge.Cuts drawing as straight segments, by kind (`line`, `rect`,
 * `circle`, `poly`, `arc`, from a gr_ or fp_ tag), in the coordinates it is
 * written in. Curves are sampled with their chords, which lie inside the true
 * edge: by default 32 per circle and 16 per arc, which is enough to keep a
 * packed part inside the outline; given `maxSagitta`, enough chords that none
 * strays further than that from the curve (a completion gate must not call a
 * pad near a curved edge off the board).
 */
function shapeSegments(kind: string, t: string, maxSagitta?: number): Segment[] {
  const segs: Segment[] = [];
  const pt = (k: string): [number, number] | null => {
    const m = new RegExp(`\\(${k}\\s+(-?[\\d.]+)\\s+(-?[\\d.]+)\\)`).exec(t);
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  const ring = (pts: [number, number][]): void => {
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      segs.push([a[0], a[1], b[0], b[1]]);
    }
  };
  /** Chords for `sweep` radians of a radius-r curve: never fewer than `coarse`. */
  const steps = (r: number, sweep: number, coarse: number): number => {
    if (!maxSagitta || r <= maxSagitta) return coarse;
    const per = 2 * Math.acos(1 - maxSagitta / r);
    return Math.min(4096, Math.max(coarse, Math.ceil(Math.abs(sweep) / per)));
  };
  const start = pt('start');
  const end = pt('end');
  if (kind === 'line' && start && end) segs.push([start[0], start[1], end[0], end[1]]);
  else if (kind === 'rect' && start && end) {
    ring([start, [end[0], start[1]], end, [start[0], end[1]]]);
  } else if (kind === 'circle') {
    const c = pt('center');
    if (!c || !end) return segs;
    const r = Math.hypot(end[0] - c[0], end[1] - c[1]);
    const n = steps(r, 2 * Math.PI, 32);
    ring(Array.from({ length: n }, (_, i) => [c[0] + r * Math.cos((2 * Math.PI * i) / n), c[1] + r * Math.sin((2 * Math.PI * i) / n)]));
  } else if (kind === 'poly') {
    ring([...t.matchAll(/\(xy\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g)].map((m) => [Number(m[1]), Number(m[2])]));
  } else if (kind === 'arc' && start && end) {
    const mid = pt('mid');
    if (!mid) {
      segs.push([start[0], start[1], end[0], end[1]]);
      return segs;
    }
    // the circle through start, mid, end; sample from start to end through mid
    const [ax, ay] = start;
    const [bx, by] = mid;
    const [cx, cy] = end;
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    if (Math.abs(d) < 1e-9) {
      segs.push([ax, ay, bx, by], [bx, by, cx, cy]);
      return segs;
    }
    const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
    const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
    const r = Math.hypot(ax - ux, ay - uy);
    const ang = (x: number, y: number): number => Math.atan2(y - uy, x - ux);
    const a0 = ang(ax, ay);
    let sweep = ang(cx, cy) - a0;
    let toMid = ang(bx, by) - a0;
    const norm = (v: number): number => ((v % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    sweep = norm(sweep);
    toMid = norm(toMid);
    if (toMid > sweep) sweep -= 2 * Math.PI; // mid lies the other way round
    const n = steps(r, sweep, 16);
    let prev: [number, number] = [ax, ay];
    for (let i = 1; i <= n; i++) {
      const a = a0 + (sweep * i) / n;
      const next: [number, number] = i === n ? [cx, cy] : [ux + r * Math.cos(a), uy + r * Math.sin(a)];
      segs.push([prev[0], prev[1], next[0], next[1]]);
      prev = next;
    }
  }
  return segs;
}

const EDGE_CUTS = /\(layer\s+"?Edge\.Cuts"?\)/;

/**
 * The board's own Edge.Cuts drawings (top-level gr_ items) as straight
 * segments; see shapeSegments for how curves are sampled. Enough to tell
 * whether a packed part lies inside an outline populate cannot resize.
 */
function outlineSegments(boardText: string, open: number, maxSagitta?: number): Segment[] {
  const segs: Segment[] = [];
  for (const span of childSpans(boardText, open)) {
    const kind = /^gr_(line|arc|circle|poly|rect)$/.exec(span.tag)?.[1];
    if (!kind) continue;
    const t = boardText.slice(span.start, span.end);
    if (EDGE_CUTS.test(t)) segs.push(...shapeSegments(kind, t, maxSagitta));
  }
  return segs;
}

/** Even-odd: inside the outline (and outside any cutout it draws). */
function insideOutline(segs: Segment[], x: number, y: number): boolean {
  let inside = false;
  for (const [x1, y1, x2, y2] of segs) {
    if (y1 > y !== y2 > y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1)) inside = !inside;
  }
  return inside;
}

/**
 * How far, in mm, a sampled curve of the outline may stray from the true one
 * in the on-board gate: chords lie inside the edge, so this is the most a pad
 * centre right at a curved edge can be misjudged by.
 */
const GATE_SAGITTA = 0.005;

/**
 * A footprint-local point in board coordinates: KiCad's Y points down, and a
 * positive angle turns counter-clockwise on screen.
 */
function placeOnBoard(fx: number, fy: number, rot: number): (x: number, y: number) => [number, number] {
  const c = Math.cos((rot * Math.PI) / 180);
  const s = Math.sin((rot * Math.PI) / 180);
  return (x, y) => [fx + x * c + y * s, fy - x * s + y * c];
}

/**
 * Footprints with a copper pad whose centre lies outside the board's Edge.Cuts
 * outline, each with those pads ("R2.1"). KiCad's DRC has no such check: its
 * board-edge clearance only looks at copper near the edge, so a part left
 * wholly off the board passes DRC, and the router cannot reach its pads. A
 * pad's (at …) is relative to its footprint and turns with it. The outline is
 * the board's own Edge.Cuts drawings and those footprints draw (a slot), with
 * curves sampled to within GATE_SAGITTA. A board with no outline of its own
 * returns none, since there is nothing to be outside of.
 * Non-plated holes are left out: a connector's locating peg may sit past the
 * edge on purpose.
 */
export function padsOutsideOutline(boardText: string): { ref: string; pads: string[] }[] {
  const open = boardText.indexOf('(kicad_pcb');
  if (open < 0) return [];
  const segs = outlineSegments(boardText, open, GATE_SAGITTA);
  if (!segs.length) return [];
  // a cutout a footprint draws (a connector's slot) is board edge too, turned
  // into board coordinates as its pads are
  for (const fp of childSpans(boardText, open)) {
    if (fp.tag !== 'footprint') continue;
    const kids = childSpans(boardText, fp.start);
    const at = kids.find((k) => k.tag === 'at');
    const [fx = 0, fy = 0, rot = 0] = at ? (boardText.slice(at.start, at.end).match(/-?[\d.]+/g)?.map(Number) ?? []) : [];
    const toBoard = placeOnBoard(fx, fy, rot);
    for (const k of kids) {
      const kind = /^fp_(line|arc|circle|poly|rect)$/.exec(k.tag)?.[1];
      if (!kind) continue;
      const t = boardText.slice(k.start, k.end);
      if (!EDGE_CUTS.test(t)) continue;
      for (const [x1, y1, x2, y2] of shapeSegments(kind, t, GATE_SAGITTA)) segs.push([...toBoard(x1, y1), ...toBoard(x2, y2)]);
    }
  }
  const root = parseSexp(boardText)[0];
  if (!root || !isList(root)) return [];
  const nums = (n: SexpNode[] | undefined): number[] => (n ?? []).slice(1).map((a) => Number(a)).filter(Number.isFinite);
  const out: { ref: string; pads: string[] }[] = [];
  for (const fp of children(root, 'footprint')) {
    let ref = '';
    for (const p of children(fp, 'property')) if (atom(p, 1) === 'Reference') ref = atom(p, 2) ?? '';
    if (!ref) for (const t of children(fp, 'fp_text')) if (atom(t, 1) === 'reference') ref = atom(t, 2) ?? '';
    const [fx = 0, fy = 0, rot = 0] = nums(child(fp, 'at'));
    const toBoard = placeOnBoard(fx, fy, rot);
    const pads: string[] = [];
    for (const pad of children(fp, 'pad')) {
      if (atom(pad, 2) === 'np_thru_hole') continue;
      const [px = 0, py = 0] = nums(child(pad, 'at'));
      if (!insideOutline(segs, ...toBoard(px, py))) pads.push(`${ref}.${atom(pad, 1) ?? '?'}`);
    }
    if (pads.length) out.push({ ref, pads });
  }
  return out;
}

/** Does any outline segment cross into the box? */
function outlineCrossesBox(segs: Segment[], b: Bounds): boolean {
  const inBox = (x: number, y: number): boolean => x > b.minX && x < b.maxX && y > b.minY && y < b.maxY;
  const cross = (p: Segment, q: Segment): boolean => {
    const o = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number =>
      Math.sign((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
    return (
      o(p[0], p[1], p[2], p[3], q[0], q[1]) * o(p[0], p[1], p[2], p[3], q[2], q[3]) < 0 &&
      o(q[0], q[1], q[2], q[3], p[0], p[1]) * o(q[0], q[1], q[2], q[3], p[2], p[3]) < 0
    );
  };
  const edges: Segment[] = [
    [b.minX, b.minY, b.maxX, b.minY],
    [b.maxX, b.minY, b.maxX, b.maxY],
    [b.maxX, b.maxY, b.minX, b.maxY],
    [b.minX, b.maxY, b.minX, b.minY],
  ];
  return segs.some((s) => inBox(s[0], s[1]) || inBox(s[2], s[3]) || edges.some((e) => cross(s, e)));
}

const GAP = 1; // mm between courtyards
const MARGIN = 1; // mm from the outline

export interface PopulateOptions {
  repoRoot: string;
  schematic: string;
  board: string;
  resolver?: FootprintResolver;
  env?: NodeJS.ProcessEnv;
}

/**
 * Put every schematic part on the board with its exact footprint (AC-15.36).
 * All-or-nothing (AC-15.37): throws `MissingFootprintsError` or a load error
 * before writing anything, and leaves a board that already holds exactly the
 * schematic's footprints untouched.
 */
export async function populateBoard(opts: PopulateOptions): Promise<PopulateResult> {
  const schPath = path.join(opts.repoRoot, opts.schematic);
  const boardPath = path.join(opts.repoRoot, opts.board);
  const netlist = parseNetlist(await exportNetlist(schPath));
  const boardText = await readFile(boardPath, 'utf8');
  const onBoard = boardFootprints(boardText);
  if (onBoard.length) {
    const cmp = boardMatchesNetlist(onBoard, netlist.parts);
    const stale = cmp.ok ? padNetMismatches(boardText, netlist) : [];
    if (cmp.ok && !stale.length) {
      return { placed: [], nets: netlist.nets.size, outline: { width: 0, height: 0, grown: false }, unchanged: true };
    }
    if (cmp.ok) {
      throw new Error(
        `${opts.board} already has the schematic's footprints, but ${stale.length} pad net(s) differ from the schematic ` +
          `(${stale.slice(0, 8).join('; ')}${stale.length > 8 ? '; …' : ''}); populate fills an empty board only`,
      );
    }
    throw new Error(
      `${opts.board} already has footprints that do not match the schematic` +
        ` (missing: ${cmp.missing.join(', ') || 'none'}; extra: ${cmp.extra.join(', ') || 'none'}; changed: ${cmp.changed.join(', ') || 'none'});` +
        ' populate fills an empty board only',
    );
  }

  const resolver =
    opts.resolver ?? (await FootprintResolver.create({ projectDir: path.dirname(boardPath), ...(opts.env ? { env: opts.env } : {}) }));
  const missing = await missingFootprints(netlist.parts, resolver);
  if (missing.length) throw new MissingFootprintsError(missing, resolver.searched);

  // net codes: sorted by name, so the same schematic always numbers the same way
  const netNames = [...netlist.nets.keys()].sort(byCodeUnit);
  const code = new Map(netNames.map((n, i) => [n, i + 1]));
  const netOf = new Map<string, [number, string]>();
  for (const [name, nodes] of netlist.nets) for (const [ref, pin] of nodes) netOf.set(`${ref}\0${pin}`, [code.get(name)!, name]);

  const mods = new Map<string, { text: string }>();
  for (const p of netlist.parts) {
    if (mods.has(p.footprint)) continue;
    const r = await resolver.resolve(p.footprint);
    if (!r.ok) throw new MissingFootprintsError([{ ref: p.ref, footprint: p.footprint, why: r.why, near: r.near }], resolver.searched);
    const text = await readFile(r.file, 'utf8');
    mods.set(p.footprint, { text });
  }
  // every netlist pin must land on a pad, or its net silently drops off the board
  const pinsOf = new Map<string, Set<string>>();
  for (const nodes of netlist.nets.values())
    for (const [ref, pin] of nodes) {
      if (!pinsOf.has(ref)) pinsOf.set(ref, new Set());
      pinsOf.get(ref)!.add(pin);
    }
  const mismatches: PadMismatch[] = [];
  for (const p of netlist.parts) {
    const pads = padNumbers(mods.get(p.footprint)!.text);
    const pins = [...(pinsOf.get(p.ref) ?? [])].filter((pin) => !pads.has(pin));
    if (pins.length) {
      mismatches.push({ ref: p.ref, footprint: p.footprint, pins: pins.sort(byRef), pads: [...pads].sort(byRef) });
    }
  }
  if (mismatches.length) throw new PadMismatchError(mismatches);

  const boundsOf = new Map(netlist.parts.map((p) => [p.ref, footprintBounds(mods.get(p.footprint)!.text, { ref: p.ref, value: p.value })]));

  // biggest first: the module anchors the pack; ties by refdes for stability
  const order = [...netlist.parts].sort((a, b) => {
    const area = (p: NetlistPart): number => {
      const bb = boundsOf.get(p.ref)!;
      return (bb.maxX - bb.minX) * (bb.maxY - bb.minY);
    };
    return area(b) - area(a) || byRef(a.ref, b.ref);
  });
  const boxes = order.map((p) => {
    const bb = boundsOf.get(p.ref)!;
    return { w: bb.maxX - bb.minX, h: bb.maxY - bb.minY };
  });

  const open = boardText.indexOf('(kicad_pcb');
  if (open < 0) throw new Error(`${opts.board} is not a KiCad board`);
  const rect = outlineRect(boardText, open);
  // an outline populate cannot resize still bounds the pack: parts go inside
  // its box, and a pack that does not fit stops instead of landing off-board
  const fixed = rect ? null : outlineBox(boardText, open);
  const origin = rect
    ? { x: rect.x1 + MARGIN, y: rect.y1 + MARGIN }
    : fixed
      ? { x: fixed.minX + MARGIN, y: fixed.minY + MARGIN }
      : { x: 100 + MARGIN, y: 100 + MARGIN };
  const totalArea = boxes.reduce((s, b) => s + (b.w + GAP) * (b.h + GAP), 0);
  const widest = Math.max(...boxes.map((b) => b.w));
  // rows as wide as the outline, or roughly square when the parts need more
  // room than it has, so a large design grows the board both ways
  const width = fixed
    ? Math.max(widest, fixed.maxX - fixed.minX - 2 * MARGIN)
    : Math.max(widest, rect ? rect.x2 - rect.x1 - 2 * MARGIN : 0, Math.sqrt(totalArea));
  const origins = shelfPack(boxes, width, GAP);

  const blocks = order.map((p, i) => {
    const bb = boundsOf.get(p.ref)!;
    return instantiateFootprint(mods.get(p.footprint)!.text, {
      fpId: p.footprint,
      ref: p.ref,
      value: p.value,
      uuid: uuidv5(`board-footprint/${p.path || p.ref}`),
      // the footprint origin sits at -minX/-minY inside its box
      at: { x: origin.x + origins[i]!.x - bb.minX, y: origin.y + origins[i]!.y - bb.minY },
      path: p.path,
      sheetname: p.sheetname,
      sheetfile: p.sheetfile,
      padNet: (pad) => netOf.get(`${p.ref}\0${pad}`),
      boardVersion: boardVersion(boardText),
    });
  });
  const usedW = Math.max(...order.map((_, i) => origins[i]!.x + boxes[i]!.w));
  const usedH = Math.max(...order.map((_, i) => origins[i]!.y + boxes[i]!.h));
  if (fixed && (usedW + 2 * MARGIN > fixed.maxX - fixed.minX || usedH + 2 * MARGIN > fixed.maxY - fixed.minY)) {
    throw new Error(
      `the parts need about ${Math.ceil(usedW + 2 * MARGIN)} x ${Math.ceil(usedH + 2 * MARGIN)} mm, more than the ` +
        `${num(fixed.maxX - fixed.minX)} x ${num(fixed.maxY - fixed.minY)} mm outline of ${opts.board}, and populate ` +
        'grows only a single-rectangle outline; enlarge the Edge.Cuts outline, then re-run',
    );
  }
  if (fixed) {
    // the box is not the board: an L-shape, a circle, or a cutout leaves parts
    // of it off-board, so every packed part must lie inside the real outline
    const segs = outlineSegments(boardText, open);
    const outside = order
      .filter((_, i) => {
        const b: Bounds = {
          minX: origin.x + origins[i]!.x,
          minY: origin.y + origins[i]!.y,
          maxX: origin.x + origins[i]!.x + boxes[i]!.w,
          maxY: origin.y + origins[i]!.y + boxes[i]!.h,
        };
        const corners: [number, number][] = [
          [b.minX, b.minY],
          [b.maxX, b.minY],
          [b.minX, b.maxY],
          [b.maxX, b.maxY],
        ];
        return corners.some(([x, y]) => !insideOutline(segs, x, y)) || outlineCrossesBox(segs, b);
      })
      .map((p) => p.ref);
    if (outside.length) {
      throw new Error(
        `packed on a grid, ${outside.join(', ')} would land outside the Edge.Cuts outline of ${opts.board}, which is not a ` +
          'single rectangle, and populate grows only a single-rectangle outline; make room inside the outline, or use a ' +
          'rectangular one and shape it after placement, then re-run',
      );
    }
  }

  // splice: net table after `(net 0 "")` (or before the first footprint-able
  // item), outline grown when the pack overflows it, footprints before the
  // board's closing paren
  let text = boardText;
  const edits: { at: number; del: number; ins: string }[] = [];
  let grown = false;
  let outline = { width: rect ? rect.x2 - rect.x1 : 0, height: rect ? rect.y2 - rect.y1 : 0 };
  if (rect) {
    const needW = usedW + 2 * MARGIN;
    const needH = usedH + 2 * MARGIN;
    if (needW > rect.x2 - rect.x1 || needH > rect.y2 - rect.y1) {
      const w = Math.ceil(Math.max(needW, rect.x2 - rect.x1));
      const h = Math.ceil(Math.max(needH, rect.y2 - rect.y1));
      const old = text.slice(rect.start, rect.end);
      const next = old
        .replace(/\(start\s+[-\d.]+\s+[-\d.]+\)/, `(start ${num(rect.x1)} ${num(rect.y1)})`)
        .replace(/\(end\s+[-\d.]+\s+[-\d.]+\)/, `(end ${num(rect.x1 + w)} ${num(rect.y1 + h)})`);
      edits.push({ at: rect.start, del: rect.end - rect.start, ins: next });
      outline = { width: w, height: h };
      grown = true;
    }
  }
  // A board with no footprints can still carry what its old parts left: copper
  // on a net would land on whichever fresh net takes its code or name, so it
  // is refused, whether the old table still declares that net or not (a
  // keepout or a net-0 track is on none). And its old net table would collide
  // with the fresh one, KiCad reading a code by its first declaration, so it
  // goes.
  const tops = childSpans(text, open);
  // read from the item's own (net …) and (net_name …) lists, never from a
  // string inside it: a silkscreen `(gr_text "(net 1)" …)` is on no net
  const onANet = (sp: Span): boolean =>
    childSpans(text, sp.start).some((c) => {
      if (c.tag !== 'net' && c.tag !== 'net_name') return false;
      const m = /^\((?:net|net_name)\s+(?:(\d+)\s*)?(?:"((?:[^"\\]|\\.)*)")?/.exec(text.slice(c.start, c.end));
      return (!!m?.[1] && m[1] !== '0') || !!m?.[2];
    });
  const wired = tops.filter((sp) => /^(segment|arc|via|zone|gr_)/.test(sp.tag) && onANet(sp)).length;
  if (wired) {
    throw new Error(
      `${opts.board} has no footprints but still has ${wired} track(s), via(s), zone(s) or shape(s) on a net; ` +
        'populate fills an empty board only: remove that copper, or start from the scaffolded board',
    );
  }
  const stale = tops.filter((sp) => sp.tag === 'net' && !/^\(net\s+0\s+""\)$/.test(text.slice(sp.start, sp.end)));
  if (stale.length) {
    // a line the stale declarations fill goes whole, so the table left behind
    // keeps its layout; one sharing its line with anything else (`(net 0 "")`)
    // goes alone, clear of the insert after net 0
    const byLine = new Map<number, Span[]>();
    for (const sp of stale) {
      const lineStart = text.lastIndexOf('\n', sp.start - 1) + 1;
      byLine.set(lineStart, [...(byLine.get(lineStart) ?? []), sp]);
    }
    for (const [lineStart, spans] of byLine) {
      const nl = text.indexOf('\n', spans[spans.length - 1]!.end);
      const lineEnd = nl < 0 ? text.length : nl;
      let rest = text.slice(lineStart, lineEnd);
      for (const sp of [...spans].reverse()) rest = rest.slice(0, sp.start - lineStart) + rest.slice(sp.end - lineStart);
      if (!rest.trim()) edits.push({ at: lineStart, del: (nl < 0 ? lineEnd : nl + 1) - lineStart, ins: '' });
      else for (const sp of spans) edits.push({ at: sp.start, del: sp.end - sp.start, ins: '' });
    }
  }
  const netDecl = netNames.map((n) => `\t(net ${code.get(n)} ${q(n)})`).join('\n');
  const net0 = /\(net\s+0\s+""\)/.exec(text);
  if (net0) edits.push({ at: net0.index + net0[0].length, del: 0, ins: `\n${netDecl}` });
  else {
    const first = childSpans(text, open).find((s) => /^(gr_|footprint|segment|via|zone)/.test(s.tag));
    const at = first ? first.start : listEnd(text, open) - 1;
    edits.push({ at, del: 0, ins: `(net 0 "")\n${netDecl}\n\t` });
  }
  const close = listEnd(text, open) - 1;
  edits.push({ at: close, del: 0, ins: `${blocks.join('\n')}\n` });
  for (const e of edits.sort((a, b) => b.at - a.at)) text = text.slice(0, e.at) + e.ins + text.slice(e.at + e.del);

  // KiCad must load it before it replaces the board (AC-15.37)
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-populate-'));
  try {
    const probe = path.join(dir, path.basename(boardPath));
    await writeFile(probe, text, 'utf8');
    const err = await kicadLoadError(probe);
    if (err) throw new Error(`the populated board does not load in KiCad, so ${opts.board} was left unchanged: ${err}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await writeFile(boardPath, text, 'utf8');
  return {
    placed: netlist.parts.map((p) => ({ ref: p.ref, footprint: p.footprint })),
    nets: netNames.length,
    outline: { ...outline, grown },
    unchanged: false,
  };
}

// ---- moving a placed footprint ----------------------------------------------

const normAngle = (a: number): number => {
  const r = Math.round((((a % 360) + 360) % 360) * 1e4) / 1e4;
  return r === 360 ? 0 : r;
};
const atText = (x: number, y: number, a: number): string => `(at ${num(x)} ${num(y)}${a ? ` ${num(a)}` : ''})`;

/** The one footprint on the board with this refdes, as a span. */
function findFootprint(boardText: string, ref: string): Span {
  const open = boardText.indexOf('(kicad_pcb');
  if (open < 0) throw new Error('not a KiCad board');
  const owns = (s: Span): boolean => {
    const t = boardText.slice(s.start, s.end);
    return t.includes(`(property "Reference" ${q(ref)}`) || t.includes(`(fp_text reference ${q(ref)}`);
  };
  const fps = childSpans(boardText, open).filter((s) => s.tag === 'footprint' && owns(s));
  if (fps.length !== 1) throw new Error(fps.length ? `more than one footprint has refdes ${ref}` : `no footprint with refdes ${ref} on the board`);
  return fps[0]!;
}

/**
 * Move (and optionally rotate) one placed footprint, found by refdes (#314).
 * A KiCad board stores every pad's and text's angle as ABSOLUTE, so turning a
 * footprint by editing only its own `(at X Y ROT)` leaves the pads facing the
 * old way: the part no longer matches its library and fine-pitch pads short
 * into each other. Its zones are stored in board coordinates, so they move
 * and turn with it too. All by anchored splices only.
 */
export function moveFootprint(boardText: string, ref: string, x: number, y: number, rotation?: number): string {
  const fp = findFootprint(boardText, ref);
  const kids = childSpans(boardText, fp.start);
  const at = kids.find((k) => k.tag === 'at');
  if (!at) throw new Error(`${ref} has no (at …) placement`);
  const nums = boardText.slice(at.start, at.end).match(/-?[\d.]+/g)?.map(Number) ?? [];
  const from = normAngle(nums[2] ?? 0);
  const to = normAngle(rotation ?? from);
  const delta = to - from;
  const edits: Edit[] = [{ start: at.start, end: at.end, text: atText(x, y, to) }];
  for (const k of kids) {
    if (k.tag !== 'zone') continue;
    const from = { x: nums[0] ?? 0, y: nums[1] ?? 0 };
    edits.push({ start: k.start, end: k.end, text: moveZonePoints(boardText.slice(k.start, k.end), from, { x, y }, delta) });
  }
  if (delta) {
    for (const k of kids) {
      if (k.tag !== 'pad' && k.tag !== 'property' && k.tag !== 'fp_text') continue;
      const own = childSpans(boardText, k.start).find((c) => c.tag === 'at');
      if (!own) continue;
      const v = boardText.slice(own.start, own.end).match(/-?[\d.]+/g)?.map(Number) ?? [];
      const rest = / unlocked\)$/.test(boardText.slice(own.start, own.end)) ? ' unlocked' : '';
      edits.push({ start: own.start, end: own.end, text: atText(v[0] ?? 0, v[1] ?? 0, normAngle((v[2] ?? 0) + delta)).replace(/\)$/, `${rest})`) });
    }
  }
  return applyEdits(boardText, edits);
}

// ---- flipping a placed footprint to the other side (#544) --------------------

/** Toggle a number's sign without reformatting it; zero stays `0`. */
const negateNum = (s: string): string => (Number(s) === 0 ? '0' : s.startsWith('-') ? s.slice(1) : `-${s}`);

/** `F.Cu` ↔ `B.Cu`, `F.SilkS` ↔ `B.SilkS`; every other layer is left alone. */
const flipLayer = (name: string): string =>
  name.startsWith('F.') ? `B.${name.slice(2)}` : name.startsWith('B.') ? `F.${name.slice(2)}` : name;

const isSideLayer = (name: string): boolean => name.startsWith('F.') || name.startsWith('B.');

/** Read the layer name from `(layer "F.Cu")`, `(layer F.Cu)`, or `(layer "F.SilkS" knockout)`. */
const readLayerName = (text: string): string | undefined => {
  const m = /\(layer\b\s+(?:"([^"]+)"|([^\s()"]+))/.exec(text);
  return m?.[1] ?? m?.[2];
};

/** Swap F./B. inside a layer list, keeping every byte of its layout. */
const swapLayers = (text: string): string =>
  text.replace(/\(layers\b([\s\S]*?)\)/g, (_, body: string) =>
    `(layers${body.replace(/(\s)("?)(F\.|B\.)([^\s()"]*)\2/g, (__, ws: string, qm: string, p: string, rest: string) => `${ws}${qm}${p === 'F.' ? 'B.' : 'F.'}${rest}${qm}`)})`,
  );

/** Swap a single `(layer "F.…")`, `(layer F.…)`, or `(layer "F.…" knockout)`. */
const swapLayer = (text: string): string =>
  text.replace(/(\(layer\b\s+)(?:"([^"]+)"|([^\s()"]+))/g, (_, prefix: string, quoted: string | undefined, bare: string | undefined) => {
    const name = quoted ?? bare!;
    return quoted !== undefined ? `${prefix}"${flipLayer(name)}"` : `${prefix}${flipLayer(name)}`;
  });

/**
 * KiCad stores a text angle in a half turn (0..180 on a canonical board) and
 * normalizes a flipped angle back into it. Keep the input's half turn instead,
 * so a non-canonical `270` (the fixture has one) survives a flip and a flip
 * back restores the exact bytes; `270` and `90` render the same text.
 */
function flipTextAngle(a: number): number {
  const n = normAngle(a);
  const base = n >= 180 ? 180 : 0;
  const r = ((((180 - n - base) % 180) + 180) % 180) + base;
  const out = r === 360 ? 0 : r;
  return a < 0 && out ? -flipTextAngle(-a) : out;
}

/** Normalize to 0..360, or to -180..180 for an angle written negative, so a flip back restores it. */
function keepSign(next: number, written: number): number {
  const n = normAngle(next);
  return written < 0 && n > 180 ? n - 360 : n;
}

/**
 * Text KiCad does not keep upright draws its stored angle as is, so a flip
 * negates it in full, keeping the written sign.
 */
const flipUnlockedAngle = (a: number): number => (a < 0 ? -normAngle(360 + a) : normAngle(360 - a));

/**
 * Mirror one `(at x y [angle])` node. The footprint keeps its position and
 * takes `180 - angle`; a pad negates its local y and takes `180 - angle`; text
 * negates its local y and takes the branch-preserving `180 - angle`, or
 * `360 - angle` when it is unlocked from keep-upright.
 */
function flipAtText(node: string, kind: 'fp' | 'pad' | 'text' | 'unlocked'): string {
  const m = /^\(at\s+(-?[\d.]+)\s+(-?[\d.]+)(?:\s+(-?[\d.]+))?([\s\S]*)\)$/.exec(node);
  if (!m) return node;
  const xs = m[1]!;
  const ys = m[2]!;
  const a = m[3] === undefined ? 0 : Number(m[3]);
  const rest = m[4] ?? '';
  const y = kind === 'fp' ? ys : negateNum(ys);
  const isText = kind === 'text' || kind === 'unlocked';
  const angle = kind === 'text' ? flipTextAngle(a) : kind === 'unlocked' ? flipUnlockedAngle(a) : keepSign(180 - a, a);
  if (isText) return m[3] === undefined && angle === 0 ? `(at ${xs} ${y}${rest})` : `(at ${xs} ${y} ${nm(angle)}${rest})`;
  return angle === 0 ? `(at ${xs} ${y}${rest})` : `(at ${xs} ${y} ${nm(angle)}${rest})`;
}

/** Mirror every `(xy|start|mid|end|center x y)` point with `map`. */
function mirrorPoints(text: string, map: (x: string, y: string) => [string, string]): string {
  return text.replace(/\((xy|start|mid|end|center)\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g, (_, tag: string, xs: string, ys: string) => {
    const [nx, ny] = map(xs, ys);
    return `(${tag} ${nx} ${ny})`;
  });
}

const negateY = (xs: string, ys: string): [string, string] => [xs, negateNum(ys)];

/** The chamfer corners live in the pad's own frame, so KiCad maps them top/bottom. */
const CHAMFER_FLIP: Record<string, string> = {
  top_left: 'bottom_left',
  bottom_left: 'top_left',
  top_right: 'bottom_right',
  bottom_right: 'top_right',
};

/** Mirror one pad: placement, layer list, shape offsets and custom primitives. */
function flipPad(text: string): string {
  const at = childSpans(text, text.indexOf('(')).find((k) => k.tag === 'at');
  let out = at ? applyEdits(text, [{ start: at.start, end: at.end, text: flipAtText(text.slice(at.start, at.end), 'pad') }]) : text;
  out = swapLayers(out);
  out = out.replace(/\(rect_delta\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g, (_, xs: string, ys: string) => `(rect_delta ${xs} ${negateNum(ys)})`);
  out = out.replace(/\(offset\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g, (_, xs: string, ys: string) => `(offset ${xs} ${negateNum(ys)})`);
  out = out.replace(/\(chamfer\s+([^)]*)\)/g, (_, body: string) => {
    const toks = body.trim().split(/\s+/).filter(Boolean).map((t) => CHAMFER_FLIP[t] ?? t);
    return `(chamfer ${toks.join(' ')})`;
  });
  // KiCad 10 writes `(tenting (front yes) (back no))`, older files `(tenting front)`
  out = out.replace(/(\(tenting\s*\(front\s+)(\w+)(\)\s*\(back\s+)(\w+)/, (_, a: string, front: string, b: string, back: string) => `${a}${back}${b}${front}`);
  out = out.replace(/\(tenting\s+(front|back)\)/, (_, side: string) => `(tenting ${side === 'front' ? 'back' : 'front'})`);
  // custom-pad primitives (and any `(offset (xy …))`) mirror y in the pad frame
  return mirrorPoints(out, negateY);
}

/** Mirror a graphic's points and swap its layer. */
function flipGraphic(text: string): string {
  return mirrorPoints(swapLayers(swapLayer(text)), negateY);
}

/** Remove a node, taking its whole line when it sits alone on one, else one leading space. */
function removeNodeEdit(text: string, start: number, end: number): Edit {
  const lineStart = text.lastIndexOf('\n', start - 1);
  if (lineStart >= 0 && /^[ \t]*$/.test(text.slice(lineStart + 1, start))) return { start: lineStart, end, text: '' };
  if (text[start - 1] === ' ') return { start: start - 1, end, text: '' };
  return { start, end, text: '' };
}

/** Insert a child on its own line just before a node's closing paren. */
function insertChildEdit(text: string, end: number, child: string): Edit {
  const close = end - 1;
  const lineStart = text.lastIndexOf('\n', close - 1);
  const indent = lineStart >= 0 ? text.slice(lineStart + 1, close) : '';
  if (lineStart >= 0 && /^[ \t]*$/.test(indent)) return { start: lineStart, end: lineStart, text: `\n${indent}\t${child}` };
  return { start: close, end: close, text: ` ${child}` };
}

/** Insert a child just before a sibling node, on its own line when the sibling has one. */
function insertBeforeEdit(text: string, start: number, child: string): Edit {
  const lineStart = text.lastIndexOf('\n', start - 1);
  const indent = text.slice(lineStart + 1, start);
  if (lineStart >= 0 && /^[ \t]*$/.test(indent)) return { start: lineStart, end: lineStart, text: `\n${indent}${child}` };
  return { start, end: start, text: `${child} ` };
}

/** The effects block a mirrored text gets when it had none: 1.27 mm, the size KiCad loads such text at. */
const MIRRORED_EFFECTS = '(effects (font (size 1.27 1.27)) (justify mirror))';

const OPPOSITE_JUSTIFY: Record<string, string> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };

/** Swap left/right and top/bottom in a text's justification. */
function swapJustify(text: string): string {
  const effects = childSpans(text, text.indexOf('(')).find((k) => k.tag === 'effects');
  const justify = effects && childSpans(text, effects.start).find((k) => k.tag === 'justify');
  if (!justify) return text;
  const next = text.slice(justify.start, justify.end).replace(/\b(left|right|top|bottom)\b/g, (side) => OPPOSITE_JUSTIFY[side]!);
  return applyEdits(text, [{ start: justify.start, end: justify.end, text: next }]);
}

/**
 * Toggle `(justify mirror)` on a side-specific text, as KiCad's flip does. Text
 * on a user layer (`Cmts.User`) keeps its justification. The add/remove pair is
 * its own inverse on the bytes.
 */
function toggleMirror(text: string): string {
  const kids = childSpans(text, text.indexOf('('));
  const effects = kids.find((k) => k.tag === 'effects');
  if (!effects) {
    const m = /\n([ \t]*)\)$/.exec(text);
    if (m) return applyEdits(text, [{ start: m.index, end: m.index, text: `\n${m[1]}\t${MIRRORED_EFFECTS}` }]);
    return `${text.slice(0, -1)} ${MIRRORED_EFFECTS})`;
  }
  const ekids = childSpans(text, effects.start);
  const justify = ekids.find((k) => k.tag === 'justify');
  if (!justify) return applyEdits(text, [insertChildEdit(text, effects.end, '(justify mirror)')]);
  const jt = text.slice(justify.start, justify.end);
  if (!/\bmirror\b/.test(jt)) {
    const inner = jt.slice(1, -1).trim();
    return applyEdits(text, [{ start: justify.start, end: justify.end, text: `(${inner === 'justify' ? 'justify mirror' : `${inner} mirror`})` }]);
  }
  const rest = jt.slice(1, -1).trim().split(/\s+/).filter((t) => t && t !== 'justify' && t !== 'mirror');
  if (rest.length) return applyEdits(text, [{ start: justify.start, end: justify.end, text: `(justify ${rest.join(' ')})` }]);
  // the justify held only `mirror`: drop it, and the effects block if it is now
  // empty or is the one this writer added
  const added = text.slice(effects.start, effects.end) === MIRRORED_EFFECTS;
  const target = !added && ekids.some((k) => k !== justify) ? justify : effects;
  return applyEdits(text, [removeNodeEdit(text, target.start, target.end)]);
}

/** Mirror a property / fp_text / fp_text_box: points, angle, layer, and mirror token. */
function flipTextLike(text: string): string {
  const kids = childSpans(text, text.indexOf('('));
  const edits: Edit[] = [];
  const at = kids.find((k) => k.tag === 'at');
  // keep-upright text turned past the half turn is redrawn upright, so its justification swaps
  let swap = false;
  if (at) {
    const node = text.slice(at.start, at.end);
    const unlocked = / unlocked\)$/.test(node) || kids.some((k) => k.tag === 'unlocked' && /\byes\b/.test(text.slice(k.start, k.end)));
    const angle = normAngle(Number(/^\(at\s+\S+\s+\S+\s+(-?[\d.]+)/.exec(node)?.[1] ?? 0));
    swap = !unlocked && angle > 0 && angle <= 180;
    edits.push({ start: at.start, end: at.end, text: flipAtText(node, unlocked ? 'unlocked' : 'text') });
  } else {
    for (const k of kids) {
      if (k.tag !== 'start' && k.tag !== 'end' && k.tag !== 'mid' && k.tag !== 'center' && k.tag !== 'pts') continue;
      edits.push({ start: k.start, end: k.end, text: mirrorPoints(text.slice(k.start, k.end), negateY) });
    }
    const angle = kids.find((k) => k.tag === 'angle');
    if (angle) {
      const m = /^\(angle\s+(-?[\d.]+)\)$/.exec(text.slice(angle.start, angle.end));
      if (m) {
        const next = normAngle(180 - Number(m[1]));
        edits.push(next === 0 ? removeNodeEdit(text, angle.start, angle.end) : { start: angle.start, end: angle.end, text: `(angle ${nm(next)})` });
      }
    } else {
      // where KiCad writes it, so removing it on the flip back restores the bytes
      const before = kids.find((k) => k.tag === 'layer');
      edits.push(before ? insertBeforeEdit(text, before.start, '(angle 180)') : insertChildEdit(text, text.length, '(angle 180)'));
    }
  }
  const layer = kids.find((k) => k.tag === 'layer');
  let sideText = false;
  if (layer) {
    const lt = text.slice(layer.start, layer.end);
    const name = readLayerName(lt);
    if (name) {
      const nextLayer = flipLayer(name);
      // inner copper text is mirrored by KiCad's flip too, though it keeps its layer
      sideText = isSideLayer(nextLayer) || /^In\d+\.Cu$/.test(nextLayer);
      edits.push({ start: layer.start, end: layer.end, text: swapLayer(lt) });
    }
  }
  let out = applyEdits(text, edits);
  if (swap) out = swapJustify(out);
  return sideText ? toggleMirror(out) : out;
}

/** Mirror a footprint's own zone, whose points are in board coordinates. */
function flipZone(text: string, px: number): string {
  const swapped = swapLayers(swapLayer(text));
  return swapped.replace(/\((xy|start|mid|end)\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g, (_, tag: string, xs: string, ys: string) => `(${tag} ${nm(2 * px - Number(xs))} ${ys})`);
}

/** Mirror a footprint's snap point, stored in board coordinates like its zones. */
function flipPoint(text: string, px: number): string {
  return swapLayer(text).replace(/\(at\s+(-?[\d.]+)/, (_, xs: string) => `(at ${nm(2 * px - Number(xs))}`);
}

/** Which copper side a placed footprint is on, read from its own layer. */
export function footprintSide(boardText: string, ref: string): 'front' | 'back' {
  const fp = findFootprint(boardText, ref);
  const layer = childSpans(boardText, fp.start).find((k) => k.tag === 'layer');
  const name = layer ? readLayerName(boardText.slice(layer.start, layer.end)) : undefined;
  if (name === 'F.Cu') return 'front';
  if (name === 'B.Cu') return 'back';
  throw new Error(`${ref} is not on a copper side (layer ${name ?? 'missing'})`);
}

/**
 * Flip one placed footprint to the other side in place, the way KiCad's
 * left-right flip does (#544): every F.* layer becomes its B.* match and the
 * reverse on the footprint, pad layer lists, graphics, text and zones; child
 * local positions mirror in y; pad angles become `180 - angle`; text angles
 * become `180 - angle` in the input's half turn (`360 - angle` for unlocked
 * text) and toggle `(justify mirror)`, and upright text turned past the half turn
 * swaps its justification;
 * footprint zones and points mirror about the footprint origin in board coordinates.
 * Pad chamfers, shape offsets, custom primitives and the footprint rotation
 * follow the same transform. Anchored splices only, and a second flip
 * restores the exact bytes. A footprint with per-layer padstack copper, a
 * dimension, image, barcode or table is refused, since neither is flipped here.
 */
export function flipFootprint(boardText: string, ref: string): string {
  const fp = findFootprint(boardText, ref);
  // which inner layer is the mirror of which depends on the stackup, so this is not attempted
  const stack = childSpans(boardText, boardText.indexOf('(kicad_pcb')).find((k) => k.tag === 'layers');
  const innerUse = /\((?:layers?|zone_layer_connections)\s[^)]*\bIn\d+\.Cu/;
  if (stack && /\bIn\d+\.Cu\b/.test(boardText.slice(stack.start, stack.end)) && innerUse.test(boardText.slice(fp.start, fp.end))) {
    throw new Error(`cannot flip ${ref}: it uses inner copper layers`);
  }
  const kids = childSpans(boardText, fp.start);
  const at = kids.find((k) => k.tag === 'at');
  const px = Number(boardText.slice(at?.start ?? fp.start, at?.end ?? fp.start).match(/-?[\d.]+/)?.[0] ?? 0);
  const edits: Edit[] = [];
  for (const k of kids) {
    const t = boardText.slice(k.start, k.end);
    if (['dimension', 'image', 'barcode', 'table'].includes(k.tag)) {
      throw new Error(`cannot flip ${ref}: it has a${k.tag === 'image' ? 'n' : ''} ${k.tag}`);
    }
    if (k.tag === 'pad' && childSpans(t, 0).some((c) => c.tag === 'padstack')) {
      throw new Error(`cannot flip ${ref}: it has a padstack with per-layer copper`);
    }
    let next: string | null = null;
    if (k.tag === 'at') next = flipAtText(t, 'fp');
    else if (k.tag === 'layer') next = swapLayer(t);
    else if (k.tag === 'pad') next = flipPad(t);
    else if (k.tag === 'property' || k.tag === 'fp_text' || k.tag === 'fp_text_box') next = flipTextLike(t);
    else if (k.tag === 'zone') next = flipZone(t, px);
    else if (k.tag === 'point') next = flipPoint(t, px);
    else if (/^fp_(line|rect|circle|arc|poly|curve)$/.test(k.tag)) next = flipGraphic(t);
    if (next !== null && next !== t) edits.push({ start: k.start, end: k.end, text: next });
  }
  return applyEdits(boardText, edits);
}
