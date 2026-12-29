/**
 * What verification checks, read from the manifest (add-part-verification
 * D10, D20): one target per component and one per alternate, each with the
 * resolved data its verdicts read and the digest of exactly that data.
 *
 * Resolution is `checkPartData`'s (add-structured-part-specs D20, D21): a
 * rating read from `value` or a footprint counts like a stated spec. Refs are
 * collected but never digested, so adding C41 to a component keeps its record
 * current; rewording a rationale, moving a group or setting `dnp` or
 * `verified` keeps it current too, because none of them is read here.
 *
 * An alternate is checked against its own identity and the ratings it
 * states, with the part's ratings for the fields it does not state: an
 * alternate stands in for the part, so where it is silent the part's rating
 * is what it must meet. Its digest covers those effective ratings, so a
 * change to the part's rating makes the alternate's record stale too.
 *
 * Offline: imports no network code.
 */
import { footprintCase } from '../kicad/parts/agree.js';
import { canonicalSha256 } from '../kicad/parts/canonical.js';
import { REGISTRY, fieldOf, parseField, requiredFields, type PartCategory, type SpecValue } from '../kicad/parts/categories.js';
import { checkPartData, type PartRecord } from '../kicad/parts/data.js';
import { canonicalManufacturer, mpnKey } from '../kicad/parts/manufacturers.js';
import type { PartsManifest, SupplierPart } from '../kicad/parts/manifest.js';
import { labelsFor } from './web/labels.js';
import type { WebTarget } from './web/prove.js';

/** One component or alternate to verify. */
export interface VerifyTarget extends WebTarget {
  /** The refs that use the component, in manifest order (never digested). */
  refs: string[];
  suppliers: SupplierPart[];
  /** SHA-256 of the canonical form of what the verdicts read (D10). */
  inputDigest: string;
  /** Fields a supplier source must match for VERIFIED (D7). */
  required: string[];
  /**
   * Fields the web must match for WEB-MATCH (D22): the required ones the web
   * can check. A required field the label table lists as not checkable on
   * the web (a capacitor's `technology`) cannot hold WEB-MATCH back; it can
   * never be proven there, and a WEB-MATCH verifies nothing anyway.
   */
  webRequired: string[];
}

/** A target's key in the record file: the component id, and the alternate's MPN when it is one. */
export const targetKey = (t: { component: string; alternate?: string }): string => (t.alternate === undefined ? t.component : `${t.component}\u0000${t.alternate}`);

/** A spec without how it was written or where it was read from: only what a verdict compares. */
function specKey(v: SpecValue): unknown {
  const { raw: _raw, from: _from, text: _text, conditions, ...rest } = v;
  return { ...rest, text: v.value === undefined && !v.range && !v.sides ? v.text : undefined, ...(conditions?.length ? { conditions: conditions.map(specKey) } : {}) };
}

function digestOf(t: Omit<VerifyTarget, 'inputDigest' | 'required' | 'webRequired' | 'refs'>, cases: { imperial?: string; metric: string }[]): string {
  const specs: Record<string, unknown> = {};
  for (const k of Object.keys(t.specs).sort()) specs[k] = specKey(t.specs[k]!);
  return canonicalSha256({
    category: t.category,
    manufacturer: t.manufacturer ?? null,
    mpn: mpnKey(t.mpn),
    specs,
    suppliers: [...t.suppliers].map((s) => ({ supplier: s.supplier, partNumber: s.partNumber.trim() })).sort((a, b) => (a.supplier + a.partNumber).localeCompare(b.supplier + b.partNumber)),
    cases: cases.map((c) => `${c.imperial ?? ''}/${c.metric}`).sort(),
  });
}

/** The fields one target must match: identity, the package where the footprint gives a chip case (D6), and every required spec. */
export function requiredOf(category: PartCategory, discriminator: string | undefined, fpCase: VerifyTarget['footprintCase']): string[] {
  return ['mpn', 'manufacturer', ...(fpCase?.imperial ? ['package'] : []), ...requiredFields(category, discriminator).map((f) => f.name)];
}

/** The required fields the web can check: identity, package, and every spec with web labels (D20, D22). */
export const webCheckable = (category: PartCategory, required: readonly string[]): string[] =>
  required.filter((f) => f === 'mpn' || f === 'manufacturer' || f === 'package' || labelsFor(category, f) !== null);

/** The fields the finder is asked for (D20). */
export const wantedFields = (t: Pick<VerifyTarget, 'webRequired'>): string[] => [...t.webRequired];

function parsedAltSpecs(category: PartCategory, raw: Record<string, string> | undefined): Record<string, SpecValue> {
  const out: Record<string, SpecValue> = {};
  for (const [name, text] of Object.entries(raw ?? {})) {
    const field = fieldOf(category, name);
    if (!field) continue;
    const r = parseField(field, text);
    if (r.ok) out[name] = r.value;
  }
  return out;
}

export interface TargetsResult {
  targets: VerifyTarget[];
  /** Refs that cannot be verified, with why (no component, no category, no MPN, `noPart`). */
  skipped: { ref: string; reason: string }[];
}

/**
 * Every verifiable target of a version 2 manifest, in component id order with
 * each component's alternates after it.
 */
export function targetsOf(manifest: PartsManifest): TargetsResult {
  const report = checkPartData(manifest);
  const byComponent = new Map<string, PartRecord[]>();
  const skipped: TargetsResult['skipped'] = [];
  for (const r of report.records) {
    if (r.noPart) {
      skipped.push({ ref: r.ref, reason: 'a board feature (noPart): nothing to buy' });
      continue;
    }
    if (!r.component) {
      skipped.push({ ref: r.ref, reason: 'names no component' });
      continue;
    }
    byComponent.set(r.component, [...(byComponent.get(r.component) ?? []), r]);
  }

  const targets: VerifyTarget[] = [];
  for (const id of [...byComponent.keys()].sort()) {
    const recs = byComponent.get(id)!;
    const first = recs[0]!;
    const refs = recs.map((r) => r.ref);
    if (!first.category) {
      for (const ref of refs) skipped.push({ ref, reason: `component ${id} has no category` });
      continue;
    }
    if (!first.mpn) {
      for (const ref of refs) skipped.push({ ref, reason: `component ${id} has no MPN` });
      continue;
    }
    const category = first.category;
    const disc = REGISTRY[category].discriminator;
    const kind = disc ? first.specs[disc]?.text : undefined;
    // every ref of one component resolves the same component data; the footprint can differ per ref
    const cases = [...new Map(recs.flatMap((r) => (r.footprint && !r.offBoard ? [footprintCase(r.footprint)] : [])).filter((c): c is NonNullable<typeof c> => !!c).map((c) => [`${c.imperial ?? ''}/${c.metric}`, c])).values()];
    // package is comparable only when every placement gives the same chip case
    const fpCase = cases.length === 1 ? cases[0]! : null;
    const base = {
      component: id,
      category,
      ...(kind ? { discriminator: kind } : {}),
      mpn: first.mpn,
      ...(first.manufacturer ? { manufacturer: canonicalManufacturer(first.manufacturer) } : {}),
      specs: first.specs,
      footprintCase: fpCase,
      ...(first.lcsc ? { lcsc: first.lcsc } : {}),
      suppliers: first.suppliers,
    };
    const required = requiredOf(category, kind, fpCase);
    targets.push({ ...base, refs, inputDigest: digestOf(base, cases), required, webRequired: webCheckable(category, required) });

    for (const alt of first.alternates) {
      const own = parsedAltSpecs(category, alt.specs);
      const altKind = (disc ? own[disc]?.text : undefined) ?? kind;
      const altBase = {
        component: id,
        alternate: alt.mpn,
        category,
        ...(altKind ? { discriminator: altKind } : {}),
        mpn: alt.mpn,
        manufacturer: canonicalManufacturer(alt.manufacturer),
        specs: { ...first.specs, ...own },
        footprintCase: fpCase,
        suppliers: [] as SupplierPart[],
      };
      const altRequired = requiredOf(category, altKind, fpCase);
      targets.push({ ...altBase, refs, inputDigest: digestOf(altBase, cases), required: altRequired, webRequired: webCheckable(category, altRequired) });
    }
  }
  return { targets, skipped };
}

/**
 * The targets a selection names: refs (`C5`) or component ids, each bringing
 * its component's alternates. Unknown names are returned so the command can
 * refuse them.
 */
export function selectTargets(all: readonly VerifyTarget[], names: readonly string[]): { selected: VerifyTarget[]; unknown: string[] } {
  if (!names.length) return { selected: [...all], unknown: [] };
  const want = new Set<string>();
  const unknown: string[] = [];
  for (const n of names) {
    const hit = all.find((t) => t.component === n || t.refs.some((r) => r.toUpperCase() === n.toUpperCase()));
    if (hit) want.add(hit.component);
    else unknown.push(n);
  }
  return { selected: all.filter((t) => want.has(t.component)), unknown };
}
