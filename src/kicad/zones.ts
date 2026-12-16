/**
 * Copper pour fills (#469, change refill-zone-fills).
 *
 * A board stores each zone's fill as computed data: `filled_polygon` blocks
 * (legacy `fill_segments`) inside the zone, valid only for the copper they
 * were filled against. Moving a pad or track into a pour leaves the old fill
 * overlapping it, and a zone written by hand has no fill at all. Only KiCad's
 * own filler computes fills correctly (thermal reliefs, island removal,
 * net-class and custom-rule clearances), and kicad-cli runs it only as part
 * of a DRC that saves the whole board in its own format.
 *
 * So the refresh fills a scratch copy beside copies of the project's rule
 * files, then splices only each zone's fill data back into the design file's
 * own text, by the same span-splicing the other writers use (SPEC §1.3), and
 * checks that KiCad reads the result back with exactly the fills it computed.
 * It returns text; callers decide whether to write it.
 *
 * KiCad 10's kicad-cli refills and saves in its DRC; KiCad 9's cannot, so there
 * the scratch copy is filled by KiCad's own Python (src/kicad/refill-zones.py,
 * the same ZONE_FILLER) and then checked with a plain DRC.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { boardResaveSupported, refillAndSave, resaveBoard, runDrc, zoneRefillSupported } from './cli.js';
import { refillPython, refillWithPython } from './python.js';
import type { CheckReport } from './report.js';
import { childSpans, type Span } from './spans.js';

/** A scratch-copy refill: fills every zone of the file, saves it over itself, and returns KiCad's DRC of the result. */
type Refill = (scratch: string) => Promise<CheckReport>;

/** How this machine refills zones: kicad-cli itself, else KiCad's Python (KiCad 9), else null. */
async function zoneRefiller(): Promise<Refill | null> {
  if (await zoneRefillSupported()) return refillAndSave;
  const python = await refillPython();
  if (!python) return null;
  return async (scratch) => {
    await refillWithPython(python, scratch);
    return runDrc(scratch);
  };
}

export class ZoneFillError extends Error {
  override name = 'ZoneFillError';
}

/** No refill here: this kicad-cli cannot refill, or this board cannot be refilled faithfully by it. */
export class ZoneRefillUnavailableError extends ZoneFillError {
  override name = 'ZoneRefillUnavailableError';
  constructor(message?: string) {
    super(
      message ??
        'this KiCad cannot refill zones: its kicad-cli has no `pcb drc --refill-zones --save-board` (KiCad 10 added them), ' +
          "and no Python with KiCad's pcbnew module, the same release as kicad-cli, was found to fill them with " +
          '(KiCad 9 bundles one; set COPPERHEAD_KICAD_PYTHON to point at it)',
    );
  }
}

/**
 * Why a board that stores teardrops as zones is not refilled: KiCad's refill
 * regenerates teardrops from the pads, vias and tracks, while the board keeps
 * the teardrops it stored, and KiCad 10 reads those back when it loads it.
 * Fills computed against the regenerated teardrops can cut into the stored
 * ones (26 clearance findings on KiCad's complex_hierarchy demo).
 */
const TEARDROP_ZONES =
  'this board stores its teardrops as zones (KiCad 8 and 9 save them so), and a KiCad refill regenerates teardrops, ' +
  'so fills computed here would not keep clear of the teardrops the board keeps';

/** Fill data inside a zone: the only children a refresh replaces. */
const FILL_TAGS = new Set(['filled_polygon', 'fill_segments']);
/** Children that make a zone a rule area (keepout), which KiCad never fills. */
const RULE_AREA_TAGS = new Set(['keepout', 'rule_area']);
/** Project files KiCad reads the board's rules from, found by the board's own name. */
const PROJECT_RULE_FILES = ['.kicad_pro', '.kicad_dru'];

export interface ZoneInfo {
  /** Match key: the zone's id, prefixed by its footprint's id for a footprint's own zone; null without an id. */
  key: string | null;
  span: Span;
  kids: Span[];
  /** The zone's `uuid`/`tstamp` child, when it has one. */
  idSpan?: Span;
  fills: Span[];
  /** The `(fill …)` child. */
  fill?: Span;
  /** The `(filled_areas_thickness …)` child. */
  thickness?: Span;
  /** A pour KiCad fills: any zone that is neither a rule area nor a teardrop. */
  fillable: boolean;
  /** A teardrop stored as a zone (KiCad 8 and 9). */
  teardrop: boolean;
  /** For messages: `the GND zone on F.Cu (3c3c3c3c)`. */
  label: string;
}

/** Every zone on the board, top-level and inside footprints, in file order. */
export function listZones(text: string): ZoneInfo[] {
  const root = text.indexOf('(kicad_pcb');
  if (root < 0) throw new ZoneFillError('not a KiCad board: no (kicad_pcb …) list');
  const out: ZoneInfo[] = [];
  childSpans(text, root).forEach((top, i) => {
    if (top.tag === 'zone') out.push(zoneInfo(text, top, null));
    else if (top.tag === 'footprint') {
      const fpKids = childSpans(text, top.start);
      const fpId = idOf(text, fpKids.find((k) => k.tag === 'uuid' || k.tag === 'tstamp')) ?? `#${i}`;
      const ref = footprintRef(text.slice(top.start, top.end));
      for (const k of fpKids) if (k.tag === 'zone') out.push(zoneInfo(text, k, { id: fpId, ref }));
    }
  });
  return out;
}

/** Whether `text` is a board with at least one zone KiCad fills; false for anything that is not a board. */
export function hasPours(text: string): boolean {
  try {
    return listZones(text).some((z) => z.fillable);
  } catch {
    return false;
  }
}

/**
 * Fillable zones that hold no fill: a pour that was drawn but never filled.
 * A zone marked `(fill yes` with no fill data is one KiCad filled to nothing
 * (all clearance, or islands it removed), so on its own it does not count.
 * Given `start`, the board as a run found it (null: there was none), such a
 * zone counts unless the starting board held it exactly as it is now: a run
 * that drew a pour, flag and all, put no copper there until something fills it.
 */
export function unfilledZones(text: string, start?: string | null): ZoneInfo[] {
  const empty = listZones(text).filter((z) => z.fillable && !z.fills.length);
  if (start === undefined) return empty.filter((z) => !(z.fill && isFillYes(text, z.fill)));
  const before = new Set<string>();
  try {
    for (const z of listZones(start ?? '')) before.add(squash(start!.slice(z.span.start, z.span.end)));
  } catch {
    // no starting board, or one that does not parse: every empty pour is the run's
  }
  return empty.filter((z) => !(z.fill && isFillYes(text, z.fill)) || !before.has(squash(text.slice(z.span.start, z.span.end))));
}

function zoneInfo(text: string, span: Span, footprint: { id: string; ref: string | null } | null): ZoneInfo {
  const kids = childSpans(text, span.start);
  const idSpan = kids.find((k) => k.tag === 'uuid' || k.tag === 'tstamp');
  const id = idOf(text, idSpan);
  const written = rawIdOf(text, idSpan);
  const net = netName(text, kids);
  const layer = kids
    .filter((k) => k.tag === 'layer' || k.tag === 'layers')
    .map((k) => [...text.slice(k.start, k.end).matchAll(/"([^"]*)"|(?<=\s)([^\s()"]+)/g)].map((m) => m[1] ?? m[2]).join(', '))
    .join(', ');
  const owner = footprint ? `${footprint.ref ?? 'a footprint'}'s ` : 'the ';
  const label = `${owner}${net ? `${net} ` : ''}zone on ${layer || 'an unknown layer'} (${written ? written.slice(0, 8) : 'no uuid'})`;
  return {
    key: id ? (footprint ? `${footprint.id}/${id}` : id) : null,
    span,
    kids,
    ...(idSpan ? { idSpan } : {}),
    fills: kids.filter((k) => FILL_TAGS.has(k.tag)),
    ...withSpan('fill', kids.find((k) => k.tag === 'fill')),
    ...withSpan('thickness', kids.find((k) => k.tag === 'filled_areas_thickness')),
    fillable: !kids.some((k) => RULE_AREA_TAGS.has(k.tag)) && !isTeardrop(text, kids),
    teardrop: isTeardrop(text, kids),
    label,
  };
}

/**
 * A teardrop KiCad 8 and 9 store as a zone (`(attr (teardrop …))`, named
 * `$teardrop_padvia$` or `$teardrop_track$`). KiCad generates teardrops from
 * the pads, vias and tracks themselves, and KiCad 10 turns these zones into
 * its own teardrops when it loads such a board: not a pour to refresh, and a
 * board that holds them is not refilled at all (TEARDROP_ZONES).
 */
function isTeardrop(text: string, kids: Span[]): boolean {
  return kids.some(
    (k) =>
      (k.tag === 'attr' && /\(teardrop\b/.test(text.slice(k.start, k.end))) ||
      (k.tag === 'name' && /^\(name\s+"\$teardrop_/.test(text.slice(k.start, k.end))),
  );
}

function withSpan<K extends string>(key: K, span: Span | undefined): Partial<Record<K, Span>> {
  return span ? ({ [key]: span } as Record<K, Span>) : {};
}

/** The id as written. */
function rawIdOf(text: string, span: Span | undefined): string | null {
  if (!span) return null;
  return /^\(\s*(?:uuid|tstamp)\s+"?([^\s")]+)"?\s*\)$/.exec(text.slice(span.start, span.end))?.[1] ?? null;
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The id as KiCad keeps it through a load and save, which is what a refilled
 * copy is matched by: a uuid in lower case, and a KiCad 5 eight-digit tstamp
 * expanded the way KiCad 6 and later expand it. KiCad gives any other id a
 * random uuid on load, so it could never match: null, as if there were none.
 */
function idOf(text: string, span: Span | undefined): string | null {
  const raw = rawIdOf(text, span)?.toLowerCase();
  if (!raw) return null;
  if (CANONICAL_UUID.test(raw)) return raw;
  if (/^[0-9a-f]{8}$/.test(raw)) return `00000000-0000-0000-0000-0000${raw}`;
  return null;
}

/** KiCad 8 writes `(net 1) (net_name "GND")`, KiCad 10 `(net "GND")`. */
function netName(text: string, kids: Span[]): string | null {
  for (const tag of ['net_name', 'net']) {
    const k = kids.find((s) => s.tag === tag);
    const name = k && /"((?:[^"\\]|\\.)*)"/.exec(text.slice(k.start, k.end))?.[1]?.replace(/\\(.)/g, '$1');
    if (name) return name;
  }
  return null;
}

function footprintRef(fpText: string): string | null {
  return (
    /\(property\s+"Reference"\s+"([^"]*)"/.exec(fpText)?.[1] ?? /\(fp_text\s+reference\s+"?([^\s")]+)/.exec(fpText)?.[1] ?? null
  );
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

function isFillYes(text: string, fill: Span): boolean {
  return /^\(fill\s+yes\b/.test(text.slice(fill.start, fill.end));
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits back to front, so earlier offsets stay valid. */
function applyEdits(text: string, edits: Edit[]): string {
  // build the output once: splicing into a running string copies the whole
  // board per edit, which is seconds on a large board with many fill blocks
  const parts: string[] = [];
  let at = text.length;
  for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (e.end > at) throw new ZoneFillError('internal: overlapping zone edits');
    parts.push(text.slice(e.end, at), e.text);
    at = e.start;
  }
  parts.push(text.slice(0, at));
  return parts.reverse().join('');
}

/** Start of the whitespace run that ends at `pos`. */
function wsStart(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  return i;
}

/** The indentation of the zone's children, read from the last child on its own line. */
function childIndent(text: string, z: ZoneInfo): string {
  for (let k = z.kids.length - 1; k >= 0; k--) {
    const ws = text.slice(wsStart(text, z.kids[k]!.start), z.kids[k]!.start);
    const nl = ws.lastIndexOf('\n');
    if (nl >= 0) return ws.slice(nl + 1);
  }
  // a zone written on one line: one level deeper than the zone itself
  const ws = text.slice(wsStart(text, z.span.start), z.span.start);
  const own = ws.slice(ws.lastIndexOf('\n') + 1);
  return own + indentUnit(own);
}

/** KiCad 7 and older indent with two spaces, KiCad 8 and later with tabs; hand-written boards with either. */
function indentUnit(indent: string): string {
  return indent.includes('\t') ? '\t' : '  ';
}

/**
 * Re-indent a block copied from the refilled file (whose children sit at
 * `from`) to the original's style (children at `to`), with its line endings.
 * The first line starts at the span itself and carries no indentation.
 */
function reindent(block: string, from: string, to: string, eol: string): string {
  const fu = indentUnit(from);
  const tu = indentUnit(to);
  return block
    .split(/\r?\n/)
    .map((line, i) => {
      if (i === 0) return line;
      const lead = /^[ \t]*/.exec(line)![0];
      const rel = lead.startsWith(from) ? lead.slice(from.length) : '';
      const depth = fu === '\t' ? (rel.match(/\t/g)?.length ?? 0) : Math.floor(rel.length / fu.length);
      return to + tu.repeat(depth) + line.slice(lead.length);
    })
    .join(eol);
}

/** The board's format version (`(version 20240108)`), 0 when absent. */
export function boardVersion(text: string): number {
  return Number(/\(version\s+(\d+)\)/.exec(text.slice(0, 4096))?.[1] ?? 0);
}

/** A uuid derived from `seed`, so the same zone gets the same id on every refresh. */
function stableUuid(seed: string): string {
  const h = createHash('sha1').update(seed).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Give every zone a unique id, and every footprint that holds a zone one too
 * (a footprint zone is matched by both). KiCad assigns a random uuid to a zone
 * or footprint that has none (or repeats one) when it loads the board, which
 * would leave the refilled copy's zone unmatchable; a hand-written pour often
 * has none. The id is derived from the item's own text and position, so a
 * second refresh gives the same one. Uses the file's own id token (`tstamp`
 * in KiCad 6/7 files). Returns the text unchanged when every id is in place.
 */
export function assignZoneIds(text: string): string {
  const zones = listZones(text);
  const token = /\(uuid\s/.test(text) || !/\(tstamp\s/.test(text) ? 'uuid' : 'tstamp';
  const seen = new Set<string>();
  const edits: Edit[] = footprintIdEdits(text, token);
  zones.forEach((z, i) => {
    if (z.key && !seen.has(z.key)) {
      seen.add(z.key);
      return;
    }
    // whitespace-free, so the same zone gets the same id with CRLF or LF, tabs or spaces
    const id = stableUuid(`${i}\n${squash(text.slice(z.span.start, z.span.end))}`);
    if (z.idSpan) {
      const old = text.slice(z.idSpan.start, z.idSpan.end);
      const tag = /^\(\s*(uuid|tstamp)/.exec(old)![1];
      edits.push({ ...z.idSpan, text: old.includes('"') ? `(${tag} "${id}")` : `(${tag} ${id})` });
    } else {
      const anchor = [...z.kids].reverse().find((k) => ['net', 'net_name', 'layer', 'layers'].includes(k.tag));
      const at = anchor ? anchor.end : z.span.start + '(zone'.length;
      edits.push({ start: at, end: at, text: token === 'uuid' ? ` (uuid "${id}")` : ` (tstamp ${id})` });
    }
    seen.add(z.key ? z.key.replace(/[^/]+$/, id) : id);
  });
  return edits.length ? applyEdits(text, edits) : text;
}

/** Ids for footprints that hold a zone and have no id, or one an earlier footprint already has. */
function footprintIdEdits(text: string, token: 'uuid' | 'tstamp'): Edit[] {
  const root = text.indexOf('(kicad_pcb');
  const seen = new Set<string>();
  const edits: Edit[] = [];
  childSpans(text, root).forEach((top, i) => {
    if (top.tag !== 'footprint') return;
    const kids = childSpans(text, top.start);
    const idSpan = kids.find((k) => k.tag === 'uuid' || k.tag === 'tstamp');
    const id = idOf(text, idSpan);
    if (id && !seen.has(id)) {
      seen.add(id);
      return;
    }
    if (!kids.some((k) => k.tag === 'zone')) return;
    const fresh = stableUuid(`footprint\n${i}\n${squash(text.slice(top.start, top.end))}`);
    seen.add(fresh);
    if (idSpan) {
      const old = text.slice(idSpan.start, idSpan.end);
      const tag = /^\(\s*(uuid|tstamp)/.exec(old)![1];
      edits.push({ ...idSpan, text: old.includes('"') ? `(${tag} "${fresh}")` : `(${tag} ${fresh})` });
      return;
    }
    // where KiCad writes it: after the footprint's layer, which follows its name
    const layer = kids.find((k) => k.tag === 'layer');
    if (!layer) return;
    edits.push({ start: layer.end, end: layer.end, text: token === 'uuid' ? ` (uuid "${fresh}")` : ` (tstamp ${fresh})` });
  });
  return edits;
}

export interface ZoneSplice {
  text: string;
  /** Labels of the zones whose fill data or flags changed. */
  changed: string[];
}

/**
 * Put the refilled copy's fill data into the original text. Per zone, matched
 * by key: replace its `filled_polygon`/`fill_segments` children with the
 * refilled ones (re-indented to the original's style and line endings), mark
 * it `(fill yes`, and give it `(filled_areas_thickness no)` where the
 * original's format would otherwise read the new fill as a legacy, thicker
 * one: when the refilled zone carries the token, or the original file is an
 * older format than the refilled copy (KiCad 10 stopped writing the token; a
 * pre-10 zone without it is read as legacy and inflated). Nothing else changes.
 */
export function spliceZoneFills(original: string, refilled: string): ZoneSplice {
  const fresh = new Map<string, ZoneInfo>();
  for (const z of listZones(refilled)) if (z.key) fresh.set(z.key, z);
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const olderFormat = boardVersion(original) < boardVersion(refilled);
  const edits: Edit[] = [];
  const changed: string[] = [];

  for (const z of listZones(original)) {
    // a rule area holds no fill, and a teardrop is KiCad's to regenerate: nothing to take for either
    if (!z.fillable) continue;
    if (!z.key) throw new ZoneFillError(`${z.label} has no uuid; zones need ids before a refill can be matched (assignZoneIds)`);
    const r = fresh.get(z.key);
    if (!r) {
      throw new ZoneFillError(
        `KiCad dropped ${z.label} when it loaded the board, so it has no fill to take; ` +
          'its outline is likely one KiCad cannot use (fewer than three points, or self-intersecting): fix or remove that zone',
      );
    }
    const before = edits.length;
    const indent = childIndent(original, z);
    const header: string[] = [];

    const oldFill = z.fills.map((f) => original.slice(f.start, f.end)).join(' ');
    const newFill = r.fills.map((f) => refilled.slice(f.start, f.end)).join(' ');
    if (squash(oldFill) !== squash(newFill)) {
      const from = childIndent(refilled, r);
      const body = r.fills.map((f) => eol + indent + reindent(refilled.slice(f.start, f.end), from, indent, eol)).join('');
      if (z.fills.length) {
        z.fills.forEach((f, i) => edits.push({ start: wsStart(original, f.start), end: f.end, text: i === 0 ? body : '' }));
      } else {
        const last = z.kids[z.kids.length - 1];
        if (!last) throw new ZoneFillError(`${z.label} has no children to place a fill after`);
        edits.push({ start: last.end, end: last.end, text: body });
      }
    }

    if (r.fill && isFillYes(refilled, r.fill)) {
      if (z.fill) {
        const head = /^\(fill(?:\s+(?:yes|no)\b)?/.exec(original.slice(z.fill.start, z.fill.end))![0];
        if (!head.endsWith('yes')) edits.push({ start: z.fill.start, end: z.fill.start + head.length, text: '(fill yes' });
      } else {
        header.push('(fill yes)');
      }
    }

    const wantThickness = r.thickness ? /\bno\b/.test(refilled.slice(r.thickness.start, r.thickness.end)) : olderFormat;
    if (wantThickness) {
      if (z.thickness) {
        if (!/\bno\b/.test(original.slice(z.thickness.start, z.thickness.end))) {
          edits.push({ start: z.thickness.start, end: z.thickness.end, text: '(filled_areas_thickness no)' });
        }
      } else {
        const minThickness = z.kids.find((k) => k.tag === 'min_thickness');
        if (minThickness) edits.push({ start: minThickness.end, end: minThickness.end, text: ' (filled_areas_thickness no)' });
        else header.push('(filled_areas_thickness no)');
      }
    }

    if (header.length) {
      // before the fill settings, or the outline: where KiCad keeps zone settings
      const anchor = (!z.fill ? undefined : z.fill) ?? z.kids.find((k) => k.tag === 'polygon') ?? z.kids[0];
      if (!anchor) throw new ZoneFillError(`${z.label} has no children to place its fill settings beside`);
      const at = wsStart(original, anchor.start);
      edits.push({ start: at, end: at, text: header.map((h) => eol + indent + h).join('') });
    }
    if (edits.length > before) changed.push(z.label);
  }
  return { text: applyEdits(original, edits), changed };
}

/**
 * Pours whose fill differs between `refilled` (the copy KiCad filled and
 * saved) and `readBack` (the spliced board after KiCad loaded and saved it
 * without refilling), named by their labels in `refilled`. Both texts come
 * from the same kicad-cli's writer, so a pour KiCad reads exactly as it
 * computed it compares equal, whitespace aside. Empty when every pour matches.
 */
export function fillMismatches(refilled: string, readBack: string): string[] {
  const fills = (text: string): Map<string, { label: string; fill: string }> =>
    new Map(
      listZones(text)
        .filter((z) => z.fillable && z.key)
        .map((z) => [
          z.key!,
          {
            label: z.label,
            fill: `${z.fill && isFillYes(text, z.fill) ? 'yes' : 'no'} ${squash(z.fills.map((f) => text.slice(f.start, f.end)).join(' '))}`,
          },
        ]),
    );
  const got = fills(readBack);
  return [...fills(refilled)].filter(([key, want]) => got.get(key)?.fill !== want.fill).map(([, want]) => want.label);
}

/**
 * Violation types (and unconnected items) where the spliced board reports
 * more findings than KiCad's DRC of the refilled copy. Empty when the splice
 * reproduces KiCad's result. The fallback check where kicad-cli cannot resave.
 */
export function spliceRegressions(spliced: CheckReport, refilled: CheckReport): string[] {
  const count = (r: CheckReport): Map<string, number> => {
    const m = new Map<string, number>();
    for (const v of [...r.violations, ...(r.intrinsic ?? [])]) m.set(v.type, (m.get(v.type) ?? 0) + 1);
    return m;
  };
  const a = count(spliced);
  const b = count(refilled);
  const worse = [...a].filter(([type, n]) => n > (b.get(type) ?? 0)).map(([type, n]) => `${type} (${n} vs ${b.get(type) ?? 0})`);
  if ((spliced.unrouted ?? 0) > (refilled.unrouted ?? 0)) {
    worse.push(`unconnected items (${spliced.unrouted} vs ${refilled.unrouted ?? 0})`);
  }
  return worse;
}

/** The copy KiCad refilled and saved, and its DRC. */
export interface RefilledCopy {
  text: string;
  report: CheckReport;
}

const SPLICE_MISMATCH = "the spliced pour fills do not match KiCad's own refill";

/**
 * Check the splice against KiCad's own refill (design D5). The spliced text
 * is written over the scratch copy, and kicad-cli loads and saves it without
 * refilling (`pcb upgrade --force`); every pour must come back with exactly
 * the fill KiCad computed. That catches a mis-spliced zone, a fill KiCad
 * would read as a legacy one and inflate, and a future format change, and it
 * names the pour. Where kicad-cli cannot resave, it falls back to comparing
 * the spliced board's DRC with the refilled copy's, per violation type, which
 * catches only differences that DRC can see.
 */
export async function verifySplice(scratchPath: string, spliced: string, refilled: RefilledCopy): Promise<void> {
  await writeFile(scratchPath, spliced, 'utf8');
  if (await boardResaveSupported()) {
    try {
      await resaveBoard(scratchPath);
    } catch (err) {
      throw new ZoneFillError(
        `${SPLICE_MISMATCH}: KiCad cannot load the spliced board (${(err as Error).message}); the board was left as it was`,
      );
    }
    const differ = fillMismatches(refilled.text, await readFile(scratchPath, 'utf8'));
    if (differ.length) {
      throw new ZoneFillError(
        `${SPLICE_MISMATCH}: KiCad reads back a different fill for ${differ.join(', ')}; the board was left as it was`,
      );
    }
    return;
  }
  const worse = spliceRegressions(await runDrc(scratchPath), refilled.report);
  if (worse.length) {
    throw new ZoneFillError(
      `${SPLICE_MISMATCH}: the spliced board has more DRC findings (${worse.join(', ')}); the board was left as it was`,
    );
  }
}

/**
 * Run `fn` on a scratch copy of the board text, written under the board's own
 * file name beside copies of the project's rule files, so KiCad applies the
 * project's net classes and custom rules. The directory is removed after.
 */
export async function inScratchProject<T>(boardPath: string, text: string, fn: (scratch: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-zones-'));
  try {
    const stem = path.basename(boardPath).replace(/\.kicad_pcb$/i, '');
    for (const ext of PROJECT_RULE_FILES) {
      const src = path.join(path.dirname(boardPath), stem + ext);
      if (existsSync(src)) await copyFile(src, path.join(dir, stem + ext));
    }
    const scratch = path.join(dir, `${stem}.kicad_pcb`);
    await writeFile(scratch, text, 'utf8');
    return await fn(scratch);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A key for the inputs a fill depends on: the board text and the project's
 * rule files beside it. Two equal keys give equal fills, so a caller that
 * found the fills current for one key need not refill again.
 */
export async function fillKey(boardPath: string, text: string): Promise<string> {
  const hash = createHash('sha256').update(text);
  const stem = path.basename(boardPath).replace(/\.kicad_pcb$/i, '');
  for (const ext of PROJECT_RULE_FILES) {
    const rules = await readFile(path.join(path.dirname(boardPath), stem + ext), 'utf8').catch(() => '');
    hash.update(`\0${ext}\0${rules}`);
  }
  return hash.digest('hex');
}

/**
 * KiCad's DRC of the board after it refills every zone with the project's
 * rules, on a scratch copy (design D9: the unrouted count of a board whose
 * pours are filled). Null when the board has no fillable zone, so its plain
 * DRC already is that count. Throws ZoneRefillUnavailableError like a refresh.
 */
export async function refilledReport(boardPath: string, text: string): Promise<CheckReport | null> {
  const zones = listZones(text);
  if (!zones.some((z) => z.fillable)) return null;
  if (zones.some((z) => z.teardrop)) throw new ZoneRefillUnavailableError(TEARDROP_ZONES);
  const refill = await zoneRefiller();
  if (!refill) throw new ZoneRefillUnavailableError();
  return inScratchProject(boardPath, assignZoneIds(text), refill);
}

/**
 * Findings a refill can change, counted alike on both sides. Library checks
 * depend on the tables beside the board, which a scratch copy lacks; without
 * them a footprint's own clearances move from `intrinsic` to `violations`, so
 * both lists count. `unrouted_increase` is the run's own finding, not KiCad's.
 */
export const fillSensitive = (r: CheckReport): number =>
  [...r.violations, ...(r.intrinsic ?? [])].filter((v) => !v.type.startsWith('lib_') && v.type !== 'unrouted_increase').length;

export interface StaleFills {
  /** A refill clears some of the in-place DRC's findings. */
  stale: boolean;
  /** Labels of the zones a refill changes; empty when the fills are current. */
  zones: string[];
  /** How many of the in-place DRC's findings the refill clears. */
  accountsFor: number;
}

/**
 * The read-only meaning of stale fills (design D8), for `check` and for
 * `run_drc` on a board it may not write: with the in-place DRC `inPlace`
 * failing, the fills are stale when the same board with refreshed fills has
 * fewer findings. A refill that changes coordinates but clears nothing (a
 * board filled by another KiCad version) is not stale. Never writes the
 * board, so the splice is not read back; throws as refreshZoneFills does.
 */
export async function staleFills(boardPath: string, inPlace: CheckReport, text?: string): Promise<StaleFills> {
  const fresh = await refreshZoneFills(boardPath, text, { verify: false });
  const accountsFor =
    fresh.zones.length && fresh.report ? Math.max(0, fillSensitive(inPlace) - fillSensitive(fresh.report)) : 0;
  return { stale: accountsFor > 0, zones: fresh.zones, accountsFor };
}

export interface ZoneFillRefresh {
  /** The board text with every zone's fill as KiCad computes it now; the input when nothing changed. */
  text: string;
  changed: boolean;
  /** Labels of the zones whose fill data or flags changed. */
  zones: string[];
  /** Zones that had no id (or a repeated one) and were given one. */
  idsAssigned: boolean;
  /**
   * KiCad's DRC of the refilled scratch copy: geometry and connectivity as
   * filled, under the project's rules. Library findings can differ from an
   * in-place run (the copy has no library tables beside it). Null when the
   * board has no fillable zone and kicad-cli was not run.
   */
  report: CheckReport | null;
}

/**
 * Refresh every zone fill on the board at `boardPath` (or on `text`, the
 * board's content when the caller already holds it), as KiCad would fill it
 * now with the project's rules. Never writes `boardPath`. Throws
 * ZoneRefillUnavailableError when kicad-cli cannot refill, and ZoneFillError
 * when a zone cannot be matched or KiCad reads the spliced fills differently.
 * `verify: false` skips that read-back, for a caller that only reads which
 * pours change and the refilled DRC, and never writes the text.
 */
export async function refreshZoneFills(
  boardPath: string,
  text?: string,
  opts: { verify?: boolean } = {},
): Promise<ZoneFillRefresh> {
  const original = text ?? (await readFile(boardPath, 'utf8'));
  const zones = listZones(original);
  if (!zones.some((z) => z.fillable)) {
    return { text: original, changed: false, zones: [], idsAssigned: false, report: null };
  }
  if (zones.some((z) => z.teardrop)) throw new ZoneRefillUnavailableError(TEARDROP_ZONES);
  const refill = await zoneRefiller();
  if (!refill) throw new ZoneRefillUnavailableError();
  const withIds = assignZoneIds(original);
  return inScratchProject(boardPath, withIds, async (scratch) => {
    const report = await refill(scratch);
    const refilled = await readFile(scratch, 'utf8');
    const splice = spliceZoneFills(withIds, refilled);
    // a splice that changed nothing returns the board's own fills, already as KiCad computes them
    if (splice.text !== withIds && opts.verify !== false) await verifySplice(scratch, splice.text, { text: refilled, report });
    return {
      text: splice.text,
      changed: splice.text !== original,
      zones: splice.changed,
      idsAssigned: withIds !== original,
      report,
    };
  });
}
