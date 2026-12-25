/**
 * A version 2 manifest against the schematic it orders for (change
 * add-structured-part-specs, design D18): which parts are fitted, what the
 * symbols say they are, whether their pins have pads, and a stated case. The
 * manifest is the source: a difference is reported naming both sides, never
 * merged, and the schematic is only read (SPEC §1.3).
 */

import { isPlaceholderCell } from '../../memory/bom-table.js';
import { lcscNumber, orderableMpn } from '../bom-export.js';
import type { FootprintResolver } from '../footprints.js';
import type { SchematicSymbol } from '../sexp.js';
import { checkPartData, listRefs, type PartRecord } from './data.js';
import { mpnKey, sameManufacturer } from './manufacturers.js';
import { MANIFEST_FILENAME, type PartsManifest } from './manifest.js';
import { checkPinsAgainstPads } from './pads.js';

export interface Disagreement {
  doc: string;
  claim: string;
  actual: string;
}

export interface Agreement {
  mismatches: Disagreement[];
  /** Pairings the library itself makes: noted, never drift. */
  notes: string[];
}

const foldName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9#]/g, '');
/** Symbol field names that carry each identity, folded. An absent field says nothing. */
const FIELD_NAMES = {
  mpn: ['mpn', 'manf#'],
  manufacturer: ['manufacturer', 'mfr'],
  lcsc: ['lcsc', 'lcscpart#', 'lcscpart', 'jlcpcbpart#', 'jlcpcbpart'],
} as const;

/** KiCad's sentinel for an empty field (`~`), or a placeholder cell: either is an absent field, which says nothing (D18). */
const isAbsentField = (v: string): boolean => v.trim() === '~' || isPlaceholderCell(v);

/** Every stated value under those names: a symbol can carry both `MPN` and `Manf#`, and either may be the stale one. */
const symbolFields = (sym: SchematicSymbol, names: readonly string[]): string[] =>
  Object.entries(sym.fields).flatMap(([k, v]) => (names.includes(foldName(k)) && !isAbsentField(v) ? [v.trim()] : []));

/**
 * The case a footprint name states, or null: a chip's imperial and metric
 * codes (`C_0603_1608Metric`), or a molded tantalum's EIA metric size
 * (`CP_EIA-3528-21_Kemet-B`). Never read from a bare code, since `0603` is a
 * different part in each system.
 */
export function footprintCase(footprint: string): { imperial?: string; metric: string } | null {
  const chip = /_(\d{4,5})_(\d{4,5})Metric/.exec(footprint);
  if (chip) return { imperial: chip[1]!, metric: chip[2]! };
  const eia = /_EIA-(\d{4})-\d{2}/.exec(footprint);
  return eia ? { metric: eia[1]! } : null;
}

/** Whether a stated case is the footprint's. The height code is never compared: one land pattern takes several heights. */
function caseFits(stated: string, fp: { imperial?: string; metric: string }): boolean {
  const [size, height] = stated.split('-');
  return height === undefined ? size === (fp.imperial ?? fp.metric) : size === fp.metric;
}

/** A transistor terminal by the names symbols and datasheets give it, or null for a name that is not one. */
const terminal = (name: string): string | null => /^(?:(G)(?:ATE)?|(S)(?:OURCE)?|(D)(?:RAIN)?|(B)(?:ASE)?|(C)(?:OLLECTOR)?|(E)(?:MITTER)?)\d*$/i.exec(name.trim())?.slice(1).find(Boolean)?.toUpperCase() ?? null;

/**
 * The stated pin map (from the datasheet) against the pins of the drawn
 * symbol: the check that catches a SOT-23 with two pins swapped. The pads it
 * lands on are the pin-to-pad check's; `compared` is false when the symbol's
 * names say nothing of terminals.
 */
export function pinMapAgainst(pinMap: string, pinNames: Readonly<Record<string, string>>): { swapped: string[]; compared: boolean } {
  const swapped: string[] = [];
  let compared = false;
  for (const [pin, role] of pinMap.split(',').map((p) => p.split('=') as [string, string])) {
    const mine = terminal(role);
    const theirs = Object.hasOwn(pinNames, pin) ? terminal(pinNames[pin]!) : null;
    if (!mine || !theirs) continue;
    compared = true;
    if (mine !== theirs) swapped.push(`pin ${pin} is ${mine}, not ${theirs}`);
  }
  return { swapped, compared };
}

const EDIT = `the manifest is the source; edit the symbol, or ${MANIFEST_FILENAME} if the symbol is right`;

function compareOne(rec: PartRecord, sym: SchematicSymbol): Disagreement[] {
  const out: Disagreement[] = [];
  const { ref } = rec;
  const add = (claim: string, actual: string): void => void out.push({ doc: MANIFEST_FILENAME, claim: `${ref} ${claim}`, actual: `${ref} ${actual}` });
  if (rec.dnp !== sym.dnp) {
    const say = (dnp: boolean): string => (dnp ? 'is not fitted (dnp)' : 'is fitted');
    add(say(rec.dnp), `${say(sym.dnp)} in the schematic (${EDIT})`);
  }
  // a part not fitted is not ordered either, so leaving it out of KiCad's BOM too is no disagreement
  if (!rec.noPart && !rec.dnp && !sym.inBom) add('is a part to order', 'is excluded from the BOM in the schematic (in_bom no); include the symbol in the BOM, or say in the manifest why it is not bought: "dnp": true, or "noPart": true for a board feature');

  const differ = (label: string, names: readonly string[], mine: string | null, same: (a: string, b: string) => boolean): void => {
    if (!mine) return;
    for (const theirs of symbolFields(sym, names)) if (!same(mine, theirs)) add(`${label} ${mine}`, `${label} ${theirs} on the symbol (${EDIT})`);
  };
  if (!rec.noPart) {
    differ('MPN', FIELD_NAMES.mpn, rec.mpn, (a, b) => mpnKey(a) === mpnKey(orderableMpn(b)));
    differ('manufacturer', FIELD_NAMES.manufacturer, rec.manufacturer, sameManufacturer);
    differ('LCSC', FIELD_NAMES.lcsc, rec.lcsc, (a, b) => a === lcscNumber(b));
  }

  const stated = rec.specs.case?.text;
  const fp = rec.footprint ? footprintCase(rec.footprint) : null;
  if (stated && fp && !caseFits(stated, fp)) {
    add(`case ${stated}`, `case ${fp.imperial ? `${fp.imperial} (${fp.metric} metric)` : fp.metric} from its footprint ${rec.footprint}; correct the case or choose the footprint that fits the part`);
  }
  return out;
}

/** `footprints` is created only when a pin check needs it: it reads the installed libraries' tables. */
export async function schematicAgreement(
  manifest: PartsManifest,
  symbols: readonly SchematicSymbol[],
  footprints: () => Promise<FootprintResolver>,
): Promise<Agreement> {
  const mismatches: Disagreement[] = [];
  const notes: string[] = [];
  if (manifest.version < 2) return { mismatches, notes };
  // a multi-unit part is several symbols with one refdes, each with its own flags and fields
  const byRef = new Map<string, SchematicSymbol[]>();
  for (const s of symbols) byRef.set(s.ref, [...(byRef.get(s.ref) ?? []), s]);
  let resolver: FootprintResolver | null = null;
  const unchecked = new Map<string, string[]>(); // footprint library → the refdes whose footprint from it is not installed
  for (const rec of checkPartData(manifest).records) {
    const units = byRef.get(rec.ref);
    if (!units) continue; // a missing refdes is the BOM.md comparison's to report
    const found = new Map(units.flatMap((u) => compareOne(rec, u)).map((d) => [`${d.claim}\n${d.actual}`, d]));
    mismatches.push(...found.values());
    const pins = new Set(units.flatMap((u) => u.pins));
    const pinMap = rec.specs.pinMap?.text;
    if (pinMap && pins.size) {
      const { swapped, compared } = pinMapAgainst(pinMap, Object.assign({}, ...units.map((u) => u.pinNames)) as Record<string, string>);
      if (swapped.length) mismatches.push({ doc: MANIFEST_FILENAME, claim: `${rec.ref} pinMap ${pinMap}`, actual: `${rec.ref} symbol ${units[0]!.libId} disagrees: ${swapped.join(', ')}; check the datasheet, then choose the symbol drawn that way or correct specs.pinMap` });
      else if (!compared) notes.push(`${rec.ref}: pinMap not checked: symbol ${units[0]!.libId} does not name its pins by terminal`);
    }
    if (!rec.footprint || !pins.size) continue;
    resolver ??= await footprints();
    const installed = await resolver.resolve(rec.footprint);
    if (!installed.ok) {
      // a machine without the library (a CI runner) cannot run the check, and must not look like a pass
      const lib = rec.footprint.split(':')[0]!;
      unchecked.set(lib, [...(unchecked.get(lib) ?? []), rec.ref]);
      continue;
    }
    const pads = await checkPinsAgainstPads(
      { ref: rec.ref, footprint: rec.footprint, symbolPins: pins, where: `change the symbol or the footprint, and ${MANIFEST_FILENAME} with it` },
      resolver,
    );
    if (pads.finding) mismatches.push({ doc: MANIFEST_FILENAME, claim: `${rec.ref} footprint ${rec.footprint} fits its symbol`, actual: pads.finding });
    if (pads.warning) notes.push(pads.warning);
  }
  for (const [lib, refs] of unchecked) notes.push(`pads not checked: ${refs.length === 1 ? 'the footprint' : 'footprints'} from library ${lib} not installed here (${listRefs(refs)})`);
  return { mismatches, notes };
}
