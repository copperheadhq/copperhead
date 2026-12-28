/**
 * The copper splice (add-autoroute-stage, design D2).
 *
 * The router's result comes back as a whole board that KiCad imported the
 * session into and saved in its own current format. That file is only read.
 * Into the original board's text this module inserts the top-level `segment`,
 * `arc` and `via` items the import has and the original does not, written in
 * the original's own syntax, before the board's closing parenthesis. Every
 * other byte of the original stays as it was (SPEC §1.3): footprints, pads,
 * the net table, existing copper, the format version.
 *
 * Items are matched by geometry, never by text: the original may be KiCad 8
 * (nets by code) while the import is KiCad 10 (nets by name).
 */
import { parseSexp, isList, child, children, type SexpNode } from '../kicad/sexp.js';
import { childSpans, listEnd } from '../kicad/spans.js';
import { uuidv5 } from '../util/uuid.js';
import { RouteError } from './errors.js';
import type { CopperAdded } from './types.js';

/**
 * Oldest board format the splice writes into: one child per line, `uuid`,
 * nets by code, as every KiCad 8 board has it. 20231120 (KiCad 8's release
 * candidates, which the copperbench fixtures are saved in) is the oldest
 * verified; KiCad 7's 20221018 single-line `tstamp` style is refused.
 */
export const MIN_SPLICE_VERSION = 20231120;

const tooOld = (version: number): RouteError =>
  new RouteError(`the board is in a format older than KiCad 8 (version ${version}); open and save it in KiCad 8 or later before routing`);

/**
 * Refuse a board older than KiCad 8's format by the version its header
 * declares, with the message the splice gives. The splice refuses such a
 * board only after the export and the router have run (the router for up to
 * router.timeoutSec), so routeBoard asks this as soon as it holds the text. A
 * text that declares no version in its first 2 KB is not refused here: the
 * later steps judge it.
 */
export function assertSpliceFormat(boardText: string): void {
  const declared = /\(version\s+(\d+)\)/.exec(boardText.slice(0, 2048));
  if (!declared) return;
  const version = Number(declared[1]);
  if (version < MIN_SPLICE_VERSION) throw tooOld(version);
}

const COPPER = new Set(['segment', 'arc', 'via']);

type Item = SexpNode[];

interface CopperItem {
  kind: 'segment' | 'arc' | 'via';
  key: string;
  node: Item;
  net: string;
}

interface Board {
  version: number;
  /** code -> name, from the top-level net table (KiCad 8/9); empty on KiCad 10. */
  netByCode: Map<string, string>;
  copper: CopperItem[];
}

const atom = (n: Item | undefined, i: number): string | undefined => {
  const v = n?.[i];
  return typeof v === 'string' ? v : undefined;
};

/** A coordinate or size as a canonical number string, rounded to 1 nm. */
const num = (s: string | undefined): string => {
  const v = Number(s);
  if (!Number.isFinite(v)) throw new RouteError(`unreadable number in copper item: ${s}`);
  const r = Math.round(v * 1e6) / 1e6;
  return String(Object.is(r, -0) ? 0 : r);
};

const pt = (n: Item | undefined): string => `${num(atom(n, 1))},${num(atom(n, 2))}`;

function readBoard(text: string, which: string): Board {
  const roots = parseSexp(text);
  const root = roots.find((r): r is Item => isList(r) && r[0] === 'kicad_pcb');
  if (!root) throw new RouteError(`the ${which} board is not a KiCad board`);
  const version = Number(atom(child(root, 'version'), 1) ?? 0);
  const netByCode = new Map<string, string>();
  for (const n of children(root, 'net')) {
    const code = atom(n, 1);
    const name = atom(n, 2);
    if (code !== undefined && name !== undefined) netByCode.set(code, name);
  }
  const netName = (item: Item): string => {
    const ref = atom(child(item, 'net'), 1);
    if (ref === undefined) return '';
    if (netByCode.size) {
      const name = netByCode.get(ref);
      if (name === undefined) throw new RouteError(`the ${which} board has a copper item on net code ${ref}, which its net table does not declare`);
      return name;
    }
    return ref;
  };
  const copper: CopperItem[] = [];
  for (const item of root) {
    if (!isList(item) || !COPPER.has(item[0] as string)) continue;
    const kind = item[0] as CopperItem['kind'];
    const net = netName(item);
    copper.push({ kind, key: keyOf(kind, item, net), node: item, net });
  }
  return { version, netByCode, copper };
}

/** A copper key without its net, the last field: the same geometry on any net. */
const netless = (key: string): string => key.slice(0, key.lastIndexOf('|'));

/** What makes two copper items the same piece of copper, whatever file syntax holds them. */
function keyOf(kind: CopperItem['kind'], item: Item, net: string): string {
  const layer = atom(child(item, 'layer'), 1) ?? '';
  if (kind === 'via') {
    const layers = (child(item, 'layers') ?? []).slice(1).filter((x): x is string => typeof x === 'string').sort();
    const flags = item.filter((x): x is string => typeof x === 'string' && (x === 'blind' || x === 'micro'));
    return ['via', pt(child(item, 'at')), num(atom(child(item, 'size'), 1)), num(atom(child(item, 'drill'), 1)), layers.join('+'), flags.join('+'), net].join('|');
  }
  const ends = [pt(child(item, 'start')), pt(child(item, 'end'))].sort();
  const mid = kind === 'arc' ? pt(child(item, 'mid')) : '';
  return [kind, layer, ends.join(';'), mid, num(atom(child(item, 'width'), 1)), net].join('|');
}

const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** One new copper item in the original's syntax: one child per line, tab-indented, as KiCad 8+ writes. */
function render(item: CopperItem, netRef: string, id: string, eol: string): string {
  const n = item.node;
  const lines: string[] = [`\t(${item.kind}`];
  const coord = (tag: string): void => {
    const c = child(n, tag);
    lines.push(`\t\t(${tag} ${atom(c, 1)} ${atom(c, 2)})`);
  };
  if (item.kind === 'via') {
    coord('at');
    lines.push(`\t\t(size ${atom(child(n, 'size'), 1)})`);
    lines.push(`\t\t(drill ${atom(child(n, 'drill'), 1)})`);
    const layers = (child(n, 'layers') ?? []).slice(1).filter((x): x is string => typeof x === 'string');
    lines.push(`\t\t(layers ${layers.map(quote).join(' ')})`);
  } else {
    coord('start');
    if (item.kind === 'arc') coord('mid');
    coord('end');
    lines.push(`\t\t(width ${atom(child(n, 'width'), 1)})`);
    lines.push(`\t\t(layer ${quote(atom(child(n, 'layer'), 1) ?? '')})`);
  }
  lines.push(`\t\t(net ${netRef})`);
  lines.push(`\t\t(uuid ${quote(id)})`);
  lines.push('\t)');
  return lines.join(eol) + eol;
}

export interface CopperSplice {
  text: string;
  added: CopperAdded;
}

/**
 * Splice the copper `imported` has and `original` lacks into `original`.
 * Throws RouteError when the import lacks any of the original's copper (the
 * router moved copper it was told was fixed), when new copper is on a net the
 * original does not declare, when the import holds a blind or micro via, or
 * when the original is older than KiCad 8's format. The same inputs always
 * give byte-identical output.
 */
export function spliceRoutedCopper(original: string, imported: string): CopperSplice {
  const orig = readBoard(original, 'original');
  if (orig.version < MIN_SPLICE_VERSION) throw tooOld(orig.version);
  const imp = readBoard(imported, 'routed');

  // multiset of the import's copper; the original's items each claim one
  const pool = new Map<string, CopperItem[]>();
  for (const c of imp.copper) pool.set(c.key, [...(pool.get(c.key) ?? []), c]);
  const lost: string[] = [];
  const lostItems: CopperItem[] = [];
  for (const c of orig.copper) {
    const same = pool.get(c.key);
    if (same?.length) same.pop();
    else {
      lost.push(`${c.kind} on ${c.net || 'no net'}`);
      lostItems.push(c);
    }
  }
  // existing copper that came back on another net: KiCad gives a track the
  // net of the pad it touches when it loads the board, so copper a moved part
  // left across a pad of another net is exported, routed and imported on that
  // net (#590). Refused like any change to fixed copper, but named for what it is
  const unclaimed = new Map<string, CopperItem[]>();
  for (const items of pool.values()) for (const c of items) unclaimed.set(netless(c.key), [...(unclaimed.get(netless(c.key)) ?? []), c]);
  const renetted = lostItems.flatMap((c) => {
    const match = unclaimed.get(netless(c.key))?.pop();
    return match && match.net !== c.net ? [`${c.kind} on ${c.net || 'no net'} read as ${match.net || 'no net'}`] : [];
  });
  if (renetted.length) {
    throw new RouteError(
      `KiCad gave ${renetted.length} existing copper item(s) another net (${[...new Set(renetted)].slice(0, 5).join(', ')}): ` +
        `they touch a pad of that net, as tracks a moved part leaves behind do. Delete them or move the part back, then route again; nothing was spliced`,
    );
  }
  if (lost.length) {
    throw new RouteError(
      `the router changed copper that was fixed before routing (${lost.length} item(s): ${[...new Set(lost)].slice(0, 5).join(', ')}); nothing was spliced`,
    );
  }

  // canonical order: KiCad's import gives new items random uuids and saves in an
  // order that follows them, so the same session imports in a different order
  // each run; sorting by geometry makes the same route splice byte-identically
  const rank = { segment: 0, arc: 1, via: 2 } as const;
  const fresh = imp.copper
    .filter((c) => pool.get(c.key)?.includes(c))
    .sort((a, b) => rank[a.kind] - rank[b.kind] || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const codeByName = new Map([...orig.netByCode].map(([code, name]) => [name, code]));
  const declared = new Set(orig.netByCode.size ? orig.netByCode.values() : nameSetOf(original));
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const added: CopperAdded = { segments: 0, arcs: 0, vias: 0 };
  const seen = new Map<string, number>();
  let insert = '';
  for (const c of fresh) {
    if (c.net && !declared.has(c.net)) throw new RouteError(`routed copper is on net "${c.net}", which the board does not have; nothing was spliced`);
    if (c.kind === 'via' && viaType(c.node) !== 'through') {
      // the splice writes every via as a through via; a blind or micro via written that way would be wrong copper
      throw new RouteError(`the router placed a ${viaType(c.node)} via, which copperhead does not splice; nothing was spliced`);
    }
    const netRef = orig.netByCode.size ? (codeByName.get(c.net) ?? '0') : quote(c.net);
    const n = seen.get(c.key) ?? 0;
    seen.set(c.key, n + 1);
    insert += render(c, netRef, uuidv5(`route/${c.key}/${n}`), eol);
    added[c.kind === 'segment' ? 'segments' : c.kind === 'arc' ? 'arcs' : 'vias']++;
  }
  if (!insert) return { text: original, added };

  const open = original.indexOf('(kicad_pcb');
  const close = listEnd(original, open) - 1; // the board's own closing paren
  return { text: original.slice(0, close) + insert + original.slice(close), added };
}

/** A via's type: `blind` or `micro` as a bare flag (`(via blind (at …) …)`) or a `(type …)` child, else `through`. */
function viaType(item: Item): string {
  const flag = item.find((x): x is string => typeof x === 'string' && (x === 'blind' || x === 'micro' || x === 'buried'));
  const typed = atom(child(item, 'type'), 1);
  return flag ?? (typed && typed !== 'through' ? typed : 'through');
}

/** Net names a KiCad 10 board (no net table) uses on its pads and copper. */
function nameSetOf(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\(net\s+"((?:[^"\\]|\\.)*)"\)/g)) names.add(m[1]!.replace(/\\(.)/g, '$1'));
  return names;
}

/** The uuids of a board's top-level tracks, arcs and vias. */
function copperIds(text: string): Map<string, { start: number; end: number }> {
  const open = text.indexOf('(kicad_pcb');
  const ids = new Map<string, { start: number; end: number }>();
  if (open < 0) return ids;
  for (const s of childSpans(text, open)) {
    if (!COPPER.has(s.tag)) continue;
    const id = /\(uuid\s+"?([^")\s]+)"?\)/.exec(text.slice(s.start, s.end))?.[1];
    if (id) ids.set(id, s);
  }
  return ids;
}

/**
 * `text` without the top-level tracks, arcs and vias that `start` (the same
 * board earlier, at the start of a run) does not have: the copper added since,
 * by the router or by hand (#590). Each item is cut with the line it sits on;
 * every other byte stays as it was. Copper without a uuid is kept.
 */
export function dropCopperAddedSince(text: string, start: string): { text: string; removed: number } {
  const keep = new Set(copperIds(start).keys());
  const cut = [...copperIds(text)].filter(([id]) => !keep.has(id)).map(([, s]) => s).sort((a, b) => b.start - a.start);
  let out = text;
  for (const s of cut) {
    let from = s.start;
    while (from > 0 && (out[from - 1] === '\t' || out[from - 1] === ' ')) from--;
    if (from > 0 && out[from - 1] === '\n') from--;
    if (from > 0 && out[from - 1] === '\r') from--;
    out = out.slice(0, from) + out.slice(s.end);
  }
  return { text: out, removed: cut.length };
}
