import { parseMarkdownTableGroups, isOffBoardCell, isNoPartCell, isPlaceholderCell, type TableRow } from '../memory/bom-table.js';

/**
 * Supplier-format BOM export (capability supplier-bom-export). Deterministic,
 * LLM-free, network-free: a pure transformation of BOM.md into files a supplier
 * accepts without hand-editing. BOM.md is the sole input (design D1) — it is
 * already drift-checked against the schematic, so exports inherit that
 * consistency guarantee.
 */

export type Supplier = 'jlcpcb' | 'digikey' | 'mouser';

export const SUPPLIERS: readonly Supplier[] = ['jlcpcb', 'digikey', 'mouser'];

/** CLI defaults for the quantity flags, shared so the "ignored for jlcpcb"
 *  note fires only when the user actually set a non-default value. */
export const DEFAULT_BOARDS = 1;
export const DEFAULT_SPARES = 10;

export function isSupplier(s: string): s is Supplier {
  return (SUPPLIERS as readonly string[]).includes(s);
}

export interface BomRow {
  refdes: string;
  value: string;
  footprint: string;
  /** MPN column value as written (may be a placeholder like "UNVERIFIED"). */
  mpn: string;
  manufacturer: string;
  /** LCSC part number when a column carries it, else ''. */
  lcsc: string;
  /** True when any cell carries the standalone token UNVERIFIED. */
  unverified: boolean;
  /** True when the MPN column carries an orderable part number (not a placeholder). */
  hasMpn: boolean;
  /** The Footprint cell is the off-board marker: bought, never placed (a battery with leads). */
  offBoard: boolean;
  /** The MPN cell is the no-part marker: a board feature with nothing to buy (a mounting hole). */
  noPart: boolean;
  /** The row carries the not-fitted marker the manifest render writes: on the board's drawing, on no order. */
  dnp?: boolean;
}

/** The DNP cell a version 2 render marks a not-fitted part with. */
export const DNP_MARKER = '(dnp)';
/**
 * The generated-file comment of a render. The marker counts only there, in the
 * table a version 2 one writes (it has an Alternates column): a hand-written
 * DNP column never kept a part off an order, and starting to now would change
 * what an existing BOM.md buys without a word.
 */
const RENDER_RE = /<!-- rendered from \S+ by copperhead draft_bom/;

// Header aliases → canonical field. Matched after normalizing a header cell to
// lowercase alphanumerics, so "LCSC Part #" and "lcsc_part" both hit `lcsc`.
const HEADER_ALIASES: Record<string, keyof Pick<BomRow, 'refdes' | 'value' | 'footprint' | 'mpn' | 'manufacturer' | 'lcsc'>> = {
  refdes: 'refdes',
  ref: 'refdes',
  designator: 'refdes',
  reference: 'refdes',
  value: 'value',
  comment: 'value',
  val: 'value',
  footprint: 'footprint',
  package: 'footprint',
  mpn: 'mpn',
  manufacturerpartnumber: 'mpn',
  mfrpartnumber: 'mpn',
  mfrpart: 'mpn',
  partnumber: 'mpn',
  manufacturer: 'manufacturer',
  mfr: 'manufacturer',
  lcsc: 'lcsc',
  lcscpart: 'lcsc',
  lcscpartnumber: 'lcsc',
};

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const UNVERIFIED_RE = /\bUNVERIFIED\b/i;

/**
 * The orderable part number in an MPN cell: the cell without its verification
 * annotation. The manifest renderer writes `RC0603FR-0710KL (UNVERIFIED)`, and
 * a supplier matches on `RC0603FR-0710KL`; the flag travels on `unverified`.
 */
export const orderableMpn = (cell: string): string =>
  markdownText(cell).replace(/\(\s*UNVERIFIED\s*\)|\bUNVERIFIED\b/gi, '').replace(/\s+/g, ' ').trim();

/**
 * A BOM.md cell's text without markdown decoration: a link reads as its text
 * (`[C25804](https://...)` is `C25804`), backticks are dropped, and emphasis
 * wrapping the whole cell (`**X**`, `*X*`, `__X__`) is unwrapped. BOM.md is
 * hand- or model-written, and a decorated part number is the same part: it must
 * group, compare and reach a supplier file as the plain number, or one part
 * splits into lines and draws "different MPNs" warnings against itself.
 */
export const markdownText = (cell: string): string => {
  let s = cell.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/`/g, '').trim();
  for (let m; (m = /^(\*\*|__|\*|_)(.+)\1$/.exec(s)); ) s = m[2]!.trim();
  return s;
};

/**
 * The LCSC number in an LCSC cell, as JLCPCB matches it: markdown emphasis
 * (backticks, `*`), spacing and a verification annotation dropped, uppercased
 * (`c25804` and `` `C25804` `` are both `C25804`). A placeholder ("-", "N/A",
 * "TBD", ...) is no LCSC number: it must not reach the upload as a part number
 * or join unrelated rows on one line (#535).
 */
export const lcscNumber = (cell: string): string => {
  const text = markdownText(cell).replace(/\(\s*UNVERIFIED\s*\)|\bUNVERIFIED\b/gi, '').trim();
  if (isPlaceholderCell(text)) return '';
  const plain = text.replace(/[`*\s]/g, '').toUpperCase();
  if (/^C\d+$/.test(plain)) return plain;
  // A cell holding exactly one number is that number, whatever surrounds it: a
  // note ("C25804 (basic)"), a product URL ("..._C25804.html"). What a note in
  // parentheses names, such as a refdes ("C15850 (same as C3)"), counts only
  // when there is no number outside it. Anything else is kept as written, so it
  // shows in the file rather than being guessed at; `hasLcscNumber` is false.
  const numbers = (s: string): string[] => [...new Set([...s.matchAll(/(?<![A-Za-z0-9])C\d+(?![A-Za-z0-9])/gi)].map((m) => m[0].toUpperCase()))];
  const outside = numbers(text.replace(/\([^)]*\)/g, ' '));
  const found = outside.length ? outside : numbers(text);
  return found.length === 1 ? found[0]! : text;
};

/** The row names an LCSC number ("C" and digits), not a note such as "pending" that JLCPCB can match to nothing. */
const hasLcscNumber = (r: BomRow): boolean => /^C\d+$/.test(r.lcsc);

/**
 * Parse BOM.md into rows by column header, tolerating extra/reordered columns.
 * Only tables that carry a recognizable Refdes header are parts tables, each
 * read by its own header; any other table in the file (the manifest render's
 * Substitutions, a cost roll-up) is not a list of parts and yields no rows.
 *
 * The drift gate this exporter runs behind (checkDrift in ../memory/drift.ts)
 * also resolves Refdes|Value|Footprint by header (parseBomTable), so a BOM.md
 * with its columns reordered exports and passes drift alike.
 */
export function parseBom(md: string): BomRow[] {
  return parseBomRecords(md).map((r) => r.row);
}

/** A parsed row with every cell of its table row, keyed by header folded to lowercase alphanumerics (first column wins). */
export interface BomRecord {
  row: BomRow;
  cells: Record<string, string>;
}

/** `parseBom`, keeping each row's cells by header: what `copperhead parts import` reads columns the export does not use from. */
export function parseBomRecords(md: string): BomRecord[] {
  const rows: BomRecord[] = [];
  const rendered = RENDER_RE.test(md);
  for (const tableRows of parseMarkdownTableGroups(md)) {
    const headerIdx = tableRows.findIndex((r) => r.cells.some((c) => HEADER_ALIASES[norm(c)] === 'refdes'));
    const header = headerIdx === -1 ? undefined : tableRows[headerIdx];
    if (!header) continue; // not a parts table
    const col: Partial<Record<keyof BomRow, number>> = {};
    header.cells.forEach((c, i) => {
      const field = HEADER_ALIASES[norm(c)];
      // First occurrence wins, so a stray later column never shadows the real one.
      if (field && col[field] === undefined) col[field] = i;
    });

    const at = (row: TableRow, field: keyof BomRow): string => {
      const i = col[field];
      return i === undefined ? '' : (row.cells[i] ?? '').trim();
    };

    for (const row of tableRows.slice(headerIdx + 1)) {
      const refdes = at(row, 'refdes');
      if (!refdes) continue; // blank line / stray row
      const mpnCell = at(row, 'mpn');
      const footprintCell = at(row, 'footprint');
      const noPart = isNoPartCell(mpnCell);
      const offBoard = isOffBoardCell(footprintCell);
      const mpn = noPart ? '' : orderableMpn(mpnCell);
      const cells: Record<string, string> = {};
      header.cells.forEach((h, i) => {
        const k = norm(h);
        if (k && !(k in cells)) cells[k] = (row.cells[i] ?? '').trim();
      });
      const v2Render = rendered && 'alternates' in cells;
      rows.push({ cells, row: {
        refdes,
        value: at(row, 'value'),
        footprint: offBoard ? '' : markdownText(footprintCell),
        mpn,
        manufacturer: at(row, 'manufacturer'),
        lcsc: lcscNumber(at(row, 'lcsc')),
        // a version 2 render writes the flag only on the MPN or LCSC cell, so a rationale that
        // says "unverified" does not unverify the part; any other table keeps the any-cell rule
        unverified: (v2Render ? [mpnCell, at(row, 'lcsc')] : row.cells).some((c) => UNVERIFIED_RE.test(c)),
        hasMpn: !isPlaceholderCell(mpn),
        offBoard,
        noPart,
        ...(v2Render && cells.dnp === DNP_MARKER ? { dnp: true } : {}),
      } });
    }
  }
  return rows;
}

/**
 * Passive footprint classifier (design D4): the library item after the `:` in a
 * KiCad footprint id starts with `R_`, `C_`, or `L_` for the passive classes
 * that lose parts to handling. Bare footprint names (no library) are matched
 * too, so `R_0603` and `Resistor_SMD:R_0603_1608Metric` both classify.
 */
export function isPassiveFootprint(footprint: string): boolean {
  const item = footprint.includes(':') ? footprint.slice(footprint.lastIndexOf(':') + 1) : footprint;
  return /^[RCL]_/.test(item.trim());
}

/**
 * Order quantity for one BOM line (requirement "Quantity arithmetic"):
 * `ceil(perBoardCount × boards × (1 + spares/100))`, raised to
 * `perBoardCount × boards + 2` for passive lines when the percentage yields
 * less — losing two 0402s to tweezers is the norm and percentage-only spares
 * under-order low-count passive lines (design D4).
 */
export function orderQuantity(
  perBoardCount: number,
  boards: number,
  sparesPercent: number,
  isPassive: boolean,
): number {
  const base = perBoardCount * boards;
  // `base * (100 + spares) / 100` keeps the multiply in whole units before the
  // divide, and the epsilon absorbs IEEE-754 dust so an exact result like 110
  // does not ceil to 111 (100 × 1.1 is 110.00000000000001 in float). The dust is
  // ~1e-13; 1e-9 is far below any real fractional quantity, so genuine fractions
  // (44.5 → 45) are unaffected.
  const withSpares = Math.ceil((base * (100 + sparesPercent)) / 100 - 1e-9);
  return isPassive ? Math.max(withSpares, base + 2) : withSpares;
}

/** Natural refdes ordering: R2 before R10, and R* before U*. */
function naturalCompare(a: string, b: string): number {
  const pa = a.match(/^([A-Za-z]*)(\d*)/);
  const pb = b.match(/^([A-Za-z]*)(\d*)/);
  const alpha = (pa?.[1] ?? '').localeCompare(pb?.[1] ?? '');
  if (alpha !== 0) return alpha;
  const na = pa?.[2] ? parseInt(pa[2], 10) : 0;
  const nb = pb?.[2] ? parseInt(pb[2], 10) : 0;
  if (na !== nb) return na - nb;
  return a.localeCompare(b);
}

/** RFC-4180 field quoting: quote when the field holds a comma, quote, or newline. */
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const csvRow = (fields: string[]): string => fields.map(csvField).join(',');

export interface ExportOptions {
  boards: number;
  spares: number;
  includeUnverified: boolean;
  /**
   * How two MPNs, or two makers, are told apart. The default compares each as
   * written, case aside, which is what BOM.md and version 1 orders have always
   * done; a version 2 manifest passes `PART_IDENTITY`.
   */
  identity?: PartIdentity;
  /** The file a warning tells the user to edit; BOM.md unless the parts come from a version 2 manifest. */
  partsFile?: string;
}

export interface PartIdentity {
  mpn: (mpn: string) => string;
  maker: (name: string) => string;
}
const AS_WRITTEN: PartIdentity = { mpn: (s) => s.toUpperCase(), maker: (s) => s.trim().toUpperCase() };

export interface ExportResult {
  /** The supplier CSV, ending in a newline. */
  csv: string;
  /** Rows that made it into the file, in emit order. */
  included: BomRow[];
  /** Rows excluded, with the reason, for the warnings footer. */
  excluded: { row: BomRow; reason: string }[];
  /** Human-readable warning/notice lines (stderr + --json). */
  warnings: string[];
  /** The file's order lines: what is bought, and for which refdes. */
  lines: OrderLine[];
}

export interface OrderLine {
  refdes: string[];
  mpn: string;
  manufacturer: string;
  lcsc: string;
  /** Pieces to order; null for JLCPCB, which counts them from the board count entered at upload. */
  quantity: number | null;
}

interface Line {
  rows: BomRow[];
  /** Representative row (first, in refdes order) for value/footprint/mpn/etc. */
  head: BomRow;
  designators: string[];
}

/**
 * Split rows into included/excluded by the ordering rules (requirement
 * "Unorderable rows are excluded and reported"): rows without an orderable
 * part number are always excluded; UNVERIFIED rows are excluded unless
 * `includeUnverified`, and even then only when they carry one. For a
 * distributor cart the part number is the MPN; for the JLCPCB assembly BOM an
 * LCSC number is one too (JLCPCB places by it), so a row with an LCSC number
 * and no MPN stays on that BOM. A board feature (no part to buy) is on no
 * order; an off-board part is bought but never placed, so it stays on a
 * distributor cart and off the assembly BOM.
 */
function partition(
  rows: BomRow[],
  supplier: Supplier,
  includeUnverified: boolean,
): { included: BomRow[]; excluded: ExportResult['excluded'] } {
  const included: BomRow[] = [];
  const excluded: ExportResult['excluded'] = [];
  for (const row of rows) {
    if (row.noPart) {
      excluded.push({ row, reason: 'board feature' });
    } else if (row.dnp) {
      excluded.push({ row, reason: 'not fitted' });
    } else if (row.offBoard && supplier === 'jlcpcb') {
      excluded.push({ row, reason: 'off-board' });
    } else if (!row.hasMpn && !(supplier === 'jlcpcb' && hasLcscNumber(row))) {
      excluded.push({ row, reason: 'no MPN' });
    } else if (row.unverified && !includeUnverified) {
      excluded.push({ row, reason: 'UNVERIFIED' });
    } else {
      included.push(row);
    }
  }
  return { included, excluded };
}

function groupBy(rows: BomRow[], key: (r: BomRow) => string): Line[] {
  const lines: Line[] = [];
  for (const groupRows of collect(rows, key).values()) {
    const sorted = [...groupRows].sort((a, b) => naturalCompare(a.refdes, b.refdes));
    // Groups are never empty (a key exists because a row produced it).
    lines.push({ rows: sorted, head: sorted[0]!, designators: sorted.map((r) => r.refdes) });
  }
  // Deterministic line order: by the first designator of each line.
  return lines.sort((a, b) => naturalCompare(a.designators[0]!, b.designators[0]!));
}

function buildWarnings(
  supplier: Supplier,
  included: BomRow[],
  excluded: ExportResult['excluded'],
  opts: ExportOptions,
): string[] {
  const { includeUnverified, partsFile = 'BOM.md' } = opts;
  const warnings: string[] = [];
  for (const { row, reason } of excluded) {
    // Nothing to buy and nothing to fix: a mounting hole or a part left off this build is not a warning.
    if (reason === 'board feature' || reason === 'not fitted') continue;
    const hint =
      reason === 'no MPN'
        ? `add an MPN in ${partsFile} — unorderable without one`
        : reason === 'off-board'
          ? 'not placed on the board; order it from a distributor (digikey | mouser export)'
          : 'verify against the datasheet or re-run with --include-unverified';
    warnings.push(`EXCLUDED (${reason}): ${row.refdes} (${row.value || 'no value'}) — ${hint}`);
  }
  if (includeUnverified) {
    for (const row of included) {
      if (row.unverified) {
        const part = row.hasMpn ? row.mpn : `LCSC ${row.lcsc}`;
        warnings.push(`INCLUDED but UNVERIFIED (--include-unverified): ${row.refdes} (${part}) — confirm before ordering`);
      }
    }
  }
  if (supplier === 'jlcpcb') {
    // The JLCPCB assembly format has no quantity column — quantity is set from
    // the board count entered at upload — so --boards/--spares never reach this
    // file. Say so when the user supplied a non-default value, or they may order
    // the wrong count expecting the flags to have taken effect.
    if (opts.boards !== DEFAULT_BOARDS || opts.spares !== DEFAULT_SPARES) {
      warnings.push(
        'NOTE: --boards/--spares are ignored for jlcpcb — quantity is set from the board count you enter at JLCPCB upload',
      );
    }
    // Name the MPN beside each designator: the JLCPCB file has no MPN column,
    // so two blank-LCSC lines with the same Comment and Footprint are otherwise
    // indistinguishable to whoever matches them by hand (#535).
    const blank = included.filter((r) => !hasLcscNumber(r)).map((r) => (r.lcsc ? `${r.refdes} (${r.mpn}; its LCSC cell says "${r.lcsc}")` : describe(r)));
    if (blank.length) {
      warnings.push(
        `NOTE: no LCSC part # for ${blank.join(', ')} — JLCPCB accepts the upload but needs manual matching for these`,
      );
    }
    // Placed by LCSC number alone: fine for JLCPCB, but no distributor cart can
    // order these, so say so before the user builds one.
    const lcscOnly = included.filter((r) => !r.hasMpn).map((r) => `${r.refdes} (LCSC ${r.lcsc})`);
    if (lcscOnly.length) {
      warnings.push(
        `NOTE: no MPN for ${lcscOnly.join(', ')} — placed by LCSC number; the digikey and mouser exports exclude ${lcscOnly.length === 1 ? 'it' : 'them'} until ${partsFile} names an MPN`,
      );
    }
    warnings.push(...lcscConsistencyWarnings(included.filter((r) => r.hasMpn), opts.identity ?? AS_WRITTEN).map((w) => w.replace(/BOM\.md/g, partsFile)));
  } else {
    warnings.push(...manufacturerWarnings(included, opts.identity ?? AS_WRITTEN).map((w) => w.replace(/BOM\.md/g, partsFile)));
  }
  return warnings;
}

const describe = (r: BomRow): string => `${r.refdes} (${r.mpn})`;

/**
 * A cart line carries one Manufacturer, taken from its first row. When rows
 * merged on one MPN name different manufacturers, the others would be dropped
 * without a word, so name them. A blank cell does not disagree.
 */
function manufacturerWarnings(included: BomRow[], id: PartIdentity): string[] {
  const warnings: string[] = [];
  const mpnKey = mpnKeyBy(id);
  for (const rows of collect(included, mpnKey).values()) {
    const named = rows.filter((r) => r.manufacturer.trim());
    if (new Set(named.map((r) => id.maker(r.manufacturer))).size > 1) {
      warnings.push(
        `WARNING: MPN ${rows[0]!.mpn} has different manufacturers: ${named
          .map((r) => `${r.refdes} (${r.manufacturer.trim()})`)
          .join(', ')} — the cart line carries one; check BOM.md`,
      );
    }
  }
  return warnings;
}

/**
 * An MPN as a part identity. Distributors match MPNs case-insensitively, so
 * `PART-6V3` and `part-6v3` are one part (a version 2 manifest also drops
 * spaces, see `PartIdentity`): every place that groups or compares
 * rows by MPN (JLCPCB lines without an LCSC number, DigiKey and Mouser cart
 * lines, the MPN/LCSC consistency warnings) uses this one key.
 */
const mpnKeyBy = (id: PartIdentity) => (r: BomRow): string => id.mpn(r.mpn);

/** Collect rows under a key, keeping first-seen order (deterministic output). */
function collect(rows: BomRow[], key: (r: BomRow) => string): Map<string, BomRow[]> {
  const map = new Map<string, BomRow[]>();
  for (const r of rows) {
    const k = key(r);
    const arr = map.get(k);
    if (arr) arr.push(r);
    else map.set(k, [r]);
  }
  return map;
}

/**
 * BOM.md disagreements between the MPN and LCSC columns. The MPN is the part;
 * the LCSC number is JLCPCB's catalog number for it, so the two must map one to
 * one. The export never repairs BOM.md (it is the source of truth), it says
 * where BOM.md contradicts itself or leaves out a number it already has:
 *
 * - one LCSC number on different MPNs: JLCPCB places that one part on every
 *   designator, so at least one row names the wrong part;
 * - one MPN under different LCSC numbers: the same part is ordered twice;
 * - one MPN with an LCSC number on some rows only: the blank rows go to manual
 *   matching although BOM.md already holds their number.
 *
 * MPNs compare through `mpnKeyBy`, as the grouping does; LCSC numbers are
 * already normalized by `lcscNumber`, so `c111` and `` `C111` `` are `C111`.
 * Only rows with an MPN take part: a row placed by LCSC number alone has no
 * MPN to agree or disagree with.
 */
function lcscConsistencyWarnings(included: BomRow[], id: PartIdentity): string[] {
  const warnings: string[] = [];
  const mpnKey = mpnKeyBy(id);
  const withLcsc = included.filter(hasLcscNumber);

  for (const [lcsc, rows] of collect(withLcsc, (r) => r.lcsc)) {
    if (new Set(rows.map(mpnKey)).size > 1) {
      warnings.push(
        `WARNING: LCSC ${lcsc} is given for different MPNs: ${rows.map(describe).join(', ')} — JLCPCB will place one part on all of them; check BOM.md`,
      );
    }
  }

  for (const rows of collect(included, mpnKey).values()) {
    const known = [...new Set(rows.filter(hasLcscNumber).map((r) => r.lcsc))];
    if (known.length > 1) {
      warnings.push(
        `WARNING: MPN ${rows[0]!.mpn} has different LCSC numbers: ${rows
          .filter(hasLcscNumber)
          .map((r) => `${r.refdes} (${r.lcsc})`)
          .join(', ')} — check BOM.md`,
      );
    } else if (known.length === 1) {
      const missing = rows.filter((r) => !hasLcscNumber(r)).map((r) => r.refdes);
      const source = rows.find(hasLcscNumber)!;
      if (missing.length) {
        warnings.push(
          `NOTE: ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} the same MPN as ${source.refdes} (${source.mpn}), which has LCSC ${known[0]} — add it to BOM.md to skip manual matching`,
        );
      }
    }
  }
  return warnings;
}

function emitJlcpcb(lines: Line[]): string {
  // JLCPCB assembly-service BOM: one line per Comment+Footprint+LCSC (or
  // Comment+Footprint+MPN when the LCSC number is blank), designators grouped.
  // Quantity is derived by JLCPCB from the designator count × the board count
  // entered at upload, so there is no quantity column here (design/proposal).
  const header = 'Comment,Designator,Footprint,LCSC Part #';
  const body = lines.map((l) =>
    csvRow([l.head.value, l.designators.join(','), l.head.footprint, l.head.lcsc]),
  );
  return [header, ...body].join('\n') + '\n';
}

const lineQuantity = (l: Line, opts: ExportOptions): number =>
  orderQuantity(l.designators.length, opts.boards, opts.spares, isPassiveFootprint(l.head.footprint));
/** A blank Manufacturer on the first row must not hide one a later row names. */
const lineManufacturer = (l: Line): string => l.rows.find((r) => r.manufacturer.trim())?.manufacturer ?? '';

function emitCart(lines: Line[], opts: ExportOptions, mpnHeader: string): string {
  // DigiKey / Mouser cart upload: one line per MPN with a computed order
  // quantity and the designators as the customer reference.
  const header = `${mpnHeader},Manufacturer,Quantity,Customer Reference`;
  const body = lines.map((l) => {
    return csvRow([l.head.mpn, lineManufacturer(l), String(lineQuantity(l, opts)), l.designators.join(',')]);
  });
  return [header, ...body].join('\n') + '\n';
}

/**
 * Build the supplier CSV plus its warnings from parsed BOM rows. Pure: no I/O,
 * so the emitters are golden-file testable in isolation (design D5).
 */
export function buildExport(rows: BomRow[], supplier: Supplier, opts: ExportOptions): ExportResult {
  const { included, excluded } = partition(rows, supplier, opts.includeUnverified);
  const mpnKey = mpnKeyBy(opts.identity ?? AS_WRITTEN);
  const lines =
    supplier === 'jlcpcb'
      ? // With an LCSC number, that number is the part JLCPCB places. Without one,
        // Comment+Footprint alone is not a part identity (a 6.3 V and a 50 V
        // 10uF 0805 share both), so the MPN keeps different parts apart (#535).
        // NUL separators cannot occur in a BOM.md cell, so keys never collide.
        groupBy(included, (r) =>
          hasLcscNumber(r) ? `${r.value}\0${r.footprint}\0${r.lcsc}` : `${r.value}\0${r.footprint}\0\0${mpnKey(r)}\0${r.lcsc}`,
        )
      : groupBy(included, mpnKey);

  let csv: string;
  if (supplier === 'jlcpcb') csv = emitJlcpcb(lines);
  else if (supplier === 'digikey') csv = emitCart(lines, opts, 'Manufacturer Part Number');
  else csv = emitCart(lines, opts, 'Mfr. Part Number');

  return {
    csv,
    included,
    excluded,
    warnings: buildWarnings(supplier, included, excluded, opts),
    lines: lines.map((l) => ({
      refdes: l.designators,
      mpn: l.head.mpn,
      manufacturer: lineManufacturer(l),
      lcsc: l.head.lcsc,
      quantity: supplier === 'jlcpcb' ? null : lineQuantity(l, opts),
    })),
  };
}
