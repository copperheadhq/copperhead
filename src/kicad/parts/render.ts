/**
 * BOM.md rendered from the parts manifest (design D1, D7): the human document
 * stays, as an output. Deterministic: the same manifest renders the same
 * bytes, which is what lets drift compare the file with its render.
 *
 * Column order keeps the canonical five first (Refdes | Value | Footprint |
 * MPN | Rationale) so every positional fallback in the existing readers still
 * lands on the right cell; Symbol is appended.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { OFF_BOARD_MARKER, NO_PART_MARKER, parseBomTable, normalizeValue, normalizeFootprint } from '../../memory/bom-table.js';
import { MANIFEST_FILENAME, type PartsManifest, type Substitution } from './manifest.js';
import { resolveParts, loadManifest, invalidManifestDetail, type ResolvedPart } from './resolve.js';
import { checkPartData, type PartRecord } from './data.js';
import { REGISTRY } from './categories.js';
import { DNP_MARKER } from '../bom-export.js';

export { readManifest, manifestPath } from './resolve.js';

export const RENDER_HEADER = `<!-- rendered from ${MANIFEST_FILENAME} by copperhead draft_bom; edit the manifest, not this table -->`;

/** The version 2 comment also names the manifest it came from, by content (design D19). */
const renderHeaderV2 = (sha256: string | undefined): string =>
  sha256 ? RENDER_HEADER.replace(' by copperhead', ` (sha256 ${sha256}) by copperhead`) : RENDER_HEADER;

/** A cell with the table's own delimiters neutralised. */
const cell = (s: string | null | undefined): string => (s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

export function renderBom(parts: ResolvedPart[], substitutions: Substitution[] = []): string {
  const lines = ['# BOM', '', RENDER_HEADER, '', '| Refdes | Value | Footprint | MPN | Rationale | Symbol |', '| --- | --- | --- | --- | --- | --- |'];
  for (const p of parts) {
    const footprint = p.offBoard ? OFF_BOARD_MARKER : cell(p.footprint);
    const mpn = p.noPart ? NO_PART_MARKER : p.mpn ? (p.verified ? cell(p.mpn) : `${cell(p.mpn)} (UNVERIFIED)`) : '';
    const symbol = p.offBoard ? '' : cell(p.libId);
    lines.push(`| ${cell(p.ref)} | ${cell(p.value)} | ${footprint} | ${mpn} | ${cell(p.rationale)} | ${symbol} |`);
  }
  if (substitutions.length) {
    lines.push('', '## Substitutions', '', '| Part | Wanted | Chosen | Reason |', '| --- | --- | --- | --- |');
    for (const s of substitutions) lines.push(`| ${cell(s.ref)} | ${cell(s.wanted)} | ${cell(s.chosen)} | ${cell(s.reason)} |`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * A version 2 render: the version 1 columns, unchanged and in order, then the
 * structured data appended (Manufacturer, LCSC, Category, Specs, Alternates),
 * so every positional reader of the first columns still reads the same cells
 * and the supplier export's header reader picks up Manufacturer and LCSC.
 *
 * The UNVERIFIED flag travels on the MPN cell, or on the LCSC cell for a part
 * ordered by LCSC number alone, so a reader of this file and the export of
 * the manifest flag the same rows.
 */
export function renderBomV2(parts: ResolvedPart[], records: PartRecord[], manifest: PartsManifest): string {
  // the column appears only when a part is not fitted, so it never sits empty
  const anyDnp = records.some((r) => r.dnp);
  const lines = [
    '# BOM',
    '',
    renderHeaderV2(manifest.sha256),
    '',
    `| Refdes | Value | Footprint | MPN | Rationale | Symbol | Manufacturer | LCSC | Category | Specs | Alternates |${anyDnp ? ' DNP |' : ''}`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |${anyDnp ? ' --- |' : ''}`,
  ];
  const entries = new Map(manifest.parts.map((e) => [e.ref, e]));
  for (const [i, p] of parts.entries()) {
    const rec = records[i]!;
    const entry = entries.get(p.ref)!;
    const footprint = p.offBoard ? OFF_BOARD_MARKER : cell(p.footprint);
    const flag = !p.verified && !p.noPart;
    const mpn = p.noPart ? NO_PART_MARKER : p.mpn ? (flag ? `${cell(p.mpn)} (UNVERIFIED)` : cell(p.mpn)) : '';
    const lcsc = rec.lcsc ? (flag && !p.mpn ? `${rec.lcsc} (UNVERIFIED)` : rec.lcsc) : '';
    const symbol = p.offBoard ? '' : cell(p.libId);
    // the category as the manifest states it, or as inferred (marked), so a reader sees which
    const category = entry.category ?? (rec.category ? `${rec.category} (inferred)` : '');
    const alternates = rec.singleSource
      ? `(single source: ${cell(rec.singleSource)})`
      : rec.alternates.map((a) => `${cell(a.manufacturer)} ${cell(a.mpn)}`).join('; ');
    lines.push(
      `| ${cell(p.ref)} | ${cell(p.value)} | ${footprint} | ${mpn} | ${cell(p.rationale)} | ${symbol} | ${cell(entry.manufacturer)} | ${lcsc} | ${cell(category)} | ${specsCell(entry.specs ?? {}, rec)} | ${alternates} |${anyDnp ? ` ${rec.dnp ? DNP_MARKER : ''} |` : ''}`,
    );
  }
  const substitutions = manifest.substitutions ?? [];
  if (substitutions.length) {
    lines.push('', '## Substitutions', '', '| Part | Wanted | Chosen | Reason |', '| --- | --- | --- | --- |');
    for (const s of substitutions) lines.push(`| ${cell(s.ref)} | ${cell(s.wanted)} | ${cell(s.chosen)} | ${cell(s.reason)} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** Specs as written, `name value`, in the registry's field order and then any other key alphabetically: deterministic. */
function specsCell(specs: Record<string, string>, rec: PartRecord): string {
  const order = rec.category ? [...REGISTRY[rec.category].required, ...REGISTRY[rec.category].optional].map((f) => f.name) : [];
  const keys = Object.keys(specs);
  const known = order.filter((k) => keys.includes(k));
  const rest = keys.filter((k) => !order.includes(k)).sort();
  return [...known, ...rest].map((k) => `${cell(k)} ${cell(specs[k])}`).join(' · ');
}

export function renderManifest(manifest: PartsManifest): string {
  const parts = resolveParts(manifest);
  if (manifest.version >= 2) return renderBomV2(parts, checkPartData(manifest).records, manifest);
  return renderBom(parts, manifest.substitutions ?? []);
}

/** Line-ending and trailing-whitespace insensitive equality for the drift comparison. */
const canon = (s: string): string => s.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n+$/, '');

/**
 * Where BOM.md differs from its manifest's render, as drift mismatches (doc,
 * claim, actual): one per refdes whose value, footprint or MPN cell differs,
 * a row the render lacks or the file lacks, and a single generic mismatch when
 * only prose outside the table changed. Empty when there is no manifest, or
 * the file is its render. A manifest file that does not parse is itself a
 * mismatch: silence there would let `check` pass on the old BOM.md while the
 * manifest it is supposed to be rendered from is broken.
 */
export async function manifestDrift(docsDir: string): Promise<{ doc: string; claim: string; actual: string }[]> {
  const loaded = await loadManifest(docsDir);
  if (loaded.state === 'absent') return [];
  if (loaded.state === 'invalid') {
    return [{ doc: MANIFEST_FILENAME, claim: 'is a valid parts manifest', actual: `${invalidManifestDetail(loaded.findings)}; fix it and run draft_bom` }];
  }
  const manifest = loaded.manifest;
  const bomPath = path.join(docsDir, 'BOM.md');
  const rendered = renderManifest(manifest);
  if (!existsSync(bomPath)) return [{ doc: 'BOM.md', claim: 'absent', actual: `${MANIFEST_FILENAME} lists ${manifest.parts.length} part(s); run draft_bom to render it` }];
  const text = await readFile(bomPath, 'utf8');
  if (canon(text) === canon(rendered)) return [];
  const out: { doc: string; claim: string; actual: string }[] = [];
  const have = new Map(parseBomTable(text).map((r) => [r.refdes, r]));
  const want = new Map(parseBomTable(rendered).map((r) => [r.refdes, r]));
  for (const [ref, w] of want) {
    const h = have.get(ref);
    if (!h) {
      out.push({ doc: 'BOM.md', claim: `${ref} absent`, actual: `${ref} (${w.value ?? ''}) in ${MANIFEST_FILENAME}` });
      continue;
    }
    if (normalizeValue(h.value) !== normalizeValue(w.value)) out.push({ doc: 'BOM.md', claim: `${ref} value ${h.value ?? ''}`, actual: `${ref} value ${w.value ?? ''} in ${MANIFEST_FILENAME}` });
    if (normalizeFootprint(h.footprint) !== normalizeFootprint(w.footprint)) out.push({ doc: 'BOM.md', claim: `${ref} footprint ${h.footprint ?? ''}`, actual: `${ref} footprint ${w.footprint ?? ''} in ${MANIFEST_FILENAME}` });
    if (normalizeValue(h.mpn) !== normalizeValue(w.mpn)) out.push({ doc: 'BOM.md', claim: `${ref} MPN ${h.mpn ?? ''}`, actual: `${ref} MPN ${w.mpn ?? ''} in ${MANIFEST_FILENAME}` });
  }
  for (const ref of have.keys()) {
    if (!want.has(ref)) out.push({ doc: 'BOM.md', claim: `${ref} exists`, actual: `${ref} not in ${MANIFEST_FILENAME}` });
  }
  if (!out.length && manifest.version >= 2) {
    // the columns version 2 adds, and the rationale and symbol: name the part, not the cell
    const rows = (md: string): Map<string, string> => new Map(canon(md).split('\n').flatMap((l) => (/^\|\s*([A-Za-z]+\d+[A-Za-z]?)\s*\|/.exec(l) ? [[l.split('|')[1]!.trim(), l] as const] : [])));
    const mine = rows(text);
    for (const [ref, line] of rows(rendered)) {
      if (want.has(ref) && mine.get(ref) !== line) out.push({ doc: 'BOM.md', claim: `${ref} row as edited`, actual: `${ref} has other data in ${MANIFEST_FILENAME}; edit it there and render again` });
    }
  }
  if (!out.length) out.push({ doc: 'BOM.md', claim: 'is its manifest render', actual: `differs from the render of ${MANIFEST_FILENAME} outside the table; run draft_bom to re-render it` });
  return out;
}
