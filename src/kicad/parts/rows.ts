/**
 * Supplier-export rows from the parts manifest (change
 * add-structured-part-specs, design D5): the manifest, not BOM.md, is what an
 * order is built from. The rows have the shape `buildExport` already takes,
 * so the CSV emitters, grouping and warnings are unchanged.
 *
 * - A version 1 manifest is read through its own render, exactly as the
 *   export read BOM.md before (the drift gate already required BOM.md to be
 *   that render), so its CSVs are byte-identical to what they were.
 * - A version 2 manifest is read from its structured fields. The rows equal
 *   what parsing its render gives (a test holds the two together), so a
 *   reader of BOM.md and the export never disagree about a part.
 */

import { isPlaceholderCell } from '../../memory/bom-table.js';
import { markdownText, orderableMpn, parseBom, type BomRow } from '../bom-export.js';
import { checkPartData, type PartDataReport } from './data.js';
import type { PartsManifest } from './manifest.js';
import { renderManifest } from './render.js';

export function manifestRows(manifest: PartsManifest, report: PartDataReport = checkPartData(manifest)): BomRow[] {
  if (manifest.version < 2) return parseBom(renderManifest(manifest));
  return report.records.map((r) => {
    const mpn = r.noPart ? '' : orderableMpn(r.mpn ?? '');
    const hasMpn = !isPlaceholderCell(mpn);
    const lcsc = r.lcsc ?? '';
    return {
      refdes: r.ref,
      value: r.value,
      footprint: r.offBoard ? '' : markdownText(r.footprint ?? ''),
      mpn,
      manufacturer: r.manufacturer ?? '',
      lcsc,
      // the render puts the flag on the MPN cell, or on the LCSC cell of a part ordered by LCSC alone
      unverified: !r.verified && !r.noPart && (!!r.mpn || !!lcsc),
      hasMpn,
      offBoard: r.offBoard,
      noPart: r.noPart,
      ...(r.dnp ? { dnp: true } : {}),
    };
  });
}
