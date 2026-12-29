/**
 * The web label table (add-part-verification D21 step 7, task 8.5): every
 * required field of every category is labelled or listed as not checkable on
 * the web, with the reason.
 */
import { describe, expect, it } from 'vitest';
import { canonicalSha256 } from '../src/kicad/parts/canonical.js';
import { CATEGORIES, enumValues, fieldOf, REGISTRY, requiredFields, type PlainKind } from '../src/kicad/parts/categories.js';
import { labelsFor, NOT_ON_WEB, notOnWebReason, WEB_LABELS, webPolicy, webPolicyDigest } from '../src/research/web/labels.js';

/** Every field a part of the category can be required to state, over every discriminator value and oneOf set. */
function requiredNames(category: (typeof CATEGORIES)[number]): Set<string> {
  const spec = REGISTRY[category];
  const disc = spec.discriminator ? (spec.required.find((f) => f.name === spec.discriminator)!.type as Extract<PlainKind, { kind: 'enum' }>) : null;
  const names = new Set<string>();
  for (const v of disc ? enumValues(disc) : [undefined]) for (const f of requiredFields(category, v)) names.add(f.name);
  for (const set of spec.oneOf ?? []) set.forEach((n) => names.add(n));
  for (const w of spec.when ?? []) for (const set of w.oneOf ?? []) set.forEach((n) => names.add(n));
  return names;
}

describe('coverage', () => {
  it.each(CATEGORIES)('every required field of %s is labelled or listed with a reason', (category) => {
    const missing = [...requiredNames(category)].filter((f) => !labelsFor(category, f) && !NOT_ON_WEB[category]?.[f]);
    expect(missing).toEqual([]);
  });

  it('no field is both labelled and listed as not checkable', () => {
    for (const [category, fields] of Object.entries(NOT_ON_WEB)) {
      for (const f of Object.keys(fields!)) expect(labelsFor(category as never, f), `${category}.${f}`).toBeNull();
    }
  });

  it('every labelled and every listed field exists in its category', () => {
    for (const table of [WEB_LABELS, NOT_ON_WEB]) {
      for (const [category, fields] of Object.entries(table)) {
        for (const f of Object.keys(fields!)) expect(fieldOf(category as never, f), `${category}.${f}`).toBeDefined();
      }
    }
  });

  it('gives a reason for a field that is not labelled', () => {
    expect(notOnWebReason('transistor', 'pinMap')).toMatch(/pin table/);
    expect(notOnWebReason('capacitor', 'capacitance')).toBeNull();
  });
});

describe('labels', () => {
  it('uses no label that is also a common word', () => {
    const common = new Set(['if', 'id', 'ic', 'in', 'on', 'at', 'is', 'or', 'a', 'an', 'to', 'of']);
    for (const fields of Object.values(WEB_LABELS)) for (const labels of Object.values(fields!)) for (const l of labels) expect(common.has(l)).toBe(false);
  });

  it('writes labels in lower case, without duplicates in one field', () => {
    for (const fields of Object.values(WEB_LABELS)) {
      for (const labels of Object.values(fields!)) {
        for (const l of labels) expect(l).toBe(l.toLowerCase());
        expect(new Set(labels).size).toBe(labels.length);
      }
    }
  });
});

describe('policy digest', () => {
  it('is the SHA-256 of the canonical form of the policy data, and stable', () => {
    expect(webPolicyDigest()).toMatch(/^[0-9a-f]{64}$/);
    expect(webPolicyDigest()).toBe(canonicalSha256(webPolicy()));
    expect(webPolicyDigest()).toBe(webPolicyDigest());
  });

  it('changes when a label changes', () => {
    const policy = JSON.parse(JSON.stringify(webPolicy())) as { labels: { capacitor: { voltage: string[] } } };
    policy.labels.capacitor.voltage.push('voltage');
    expect(canonicalSha256(policy)).not.toBe(webPolicyDigest());
  });
});
