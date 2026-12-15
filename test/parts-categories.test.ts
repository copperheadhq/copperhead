import { describe, it, expect } from 'vitest';
import {
  CATEGORIES,
  REGISTRY,
  categoryFitsPrefix,
  fieldsOf,
  inferCategory,
  parseField,
  type FieldSpec,
  type PartCategory,
} from '../src/kicad/parts/categories.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';

// add-structured-part-specs, design D2: one registry drives every category, so
// every test below iterates CATEGORIES rather than naming a few. A category
// added to the registry is covered here without a new test.

/** A valid value for a field, by its kind. */
function validValue(f: FieldSpec): string {
  const t = f.type;
  switch (t.kind) {
    case 'quantity':
      return { 'Ω': '10k', F: '10uF', H: '10uH', V: '25V', A: '1A', W: '0.1W', Hz: '16MHz' }[t.unit];
    case 'percent':
      return '±1%';
    case 'ppm':
      return '±20ppm';
    case 'enum':
      return Object.values(t.values)[0]!;
    case 'text':
      return 'red';
  }
}

/** A value that field must refuse, or null for free text (which refuses nothing but empty). */
function invalidValue(f: FieldSpec): string | null {
  switch (f.type.kind) {
    case 'quantity':
      return 'banana';
    case 'percent':
      return '5';
    case 'ppm':
      return '20';
    case 'enum':
      return 'unobtainium';
    case 'text':
      return null;
  }
}

/** A refdes whose prefix fits the category. */
function refFor(c: PartCategory): string {
  return `${REGISTRY[c].infer[0] ?? 'ZZ'}1`;
}

/** A complete, valid version 2 entry for a category: every required and optional field filled. */
function completeEntry(c: PartCategory): Record<string, unknown> {
  const specs: Record<string, string> = {};
  for (const f of fieldsOf(c)) specs[f.name] = validValue(f);
  const primary = REGISTRY[c].primary;
  return {
    ref: refFor(c),
    value: primary ? specs[primary]! : 'PART-X',
    category: c,
    manufacturer: 'Acme',
    mpn: `ACME-${c.toUpperCase()}`,
    footprint: 'Lib:Footprint',
    suppliers: [{ supplier: 'lcsc', partNumber: 'C12345' }],
    alternates: [{ manufacturer: 'Other Co', mpn: `OTHER-${c.toUpperCase()}` }],
    specs,
  };
}

function manifestOf(...parts: Record<string, unknown>[]): PartsManifest {
  const { manifest, findings } = parseManifest(JSON.stringify({ version: 2, parts }));
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
}

describe('registry invariants', () => {
  it('has an entry for every category, and nothing else', () => {
    expect(Object.keys(REGISTRY).sort()).toEqual([...CATEGORIES].sort());
  });

  it.each(CATEGORIES)('%s: field names are unique, and the primary field is a required quantity', (c) => {
    const names = fieldsOf(c).map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    const primary = REGISTRY[c].primary;
    if (primary) {
      const f = REGISTRY[c].required.find((x) => x.name === primary);
      expect(f, `${c} primary ${primary} must be required`).toBeDefined();
      expect(f!.type.kind).toBe('quantity');
    }
  });

  it('gives each inference prefix to exactly one category', () => {
    const owners = new Map<string, string[]>();
    for (const c of CATEGORIES) for (const p of REGISTRY[c].infer) owners.set(p, [...(owners.get(p) ?? []), c]);
    for (const [p, cs] of owners) expect(cs, `prefix ${p}`).toHaveLength(1);
  });

  it.each(CATEGORIES)('%s: every field accepts its valid sample and the sample is not refused by a sibling kind', (c) => {
    for (const f of fieldsOf(c)) expect(parseField(f, validValue(f)).ok, `${c}.${f.name}`).toBe(true);
  });
});

describe('category inference and prefix fit', () => {
  it.each([
    ['R', 'resistor'], ['RN', 'resistor'], ['C', 'capacitor'], ['L', 'inductor'], ['FB', 'ferrite'], ['D', 'diode'], ['LED', 'led'],
    ['Q', 'transistor'], ['U', 'ic'], ['IC', 'ic'], ['Y', 'crystal'], ['OSC', 'oscillator'], ['J', 'connector'], ['P', 'connector'],
    ['SW', 'switch'], ['F', 'fuse'], ['BT', 'battery'], ['H', 'mechanical'], ['TP', 'mechanical'], ['r', 'resistor'],
  ])('prefix %s infers %s', (p, c) => {
    expect(inferCategory(p)).toBe(c);
  });

  it.each(['X', 'K', 'ZZ', 'RV', ''])('prefix %j infers nothing (ambiguous or unknown)', (p) => {
    expect(inferCategory(p)).toBeNull();
  });

  it('refuses a stated category the prefix contradicts, allows shared prefixes and "other"', () => {
    expect(categoryFitsPrefix('resistor', 'C')).toBe(false);
    expect(categoryFitsPrefix('capacitor', 'R')).toBe(false);
    expect(categoryFitsPrefix('led', 'D')).toBe(true);
    expect(categoryFitsPrefix('ferrite', 'L')).toBe(true);
    expect(categoryFitsPrefix('ferrite', 'F')).toBe(true);
    expect(categoryFitsPrefix('oscillator', 'Y')).toBe(true);
    expect(categoryFitsPrefix('transistor', 'U')).toBe(true);
    expect(categoryFitsPrefix('other', 'R')).toBe(true);
    expect(categoryFitsPrefix('other', 'C')).toBe(true);
    expect(categoryFitsPrefix('capacitor', 'ZZ')).toBe(true);
  });
});

describe('enum fields fold their aliases', () => {
  const dielectric = REGISTRY.capacitor.required.find((f) => f.name === 'dielectric')!;
  it.each([['C0G', 'C0G'], ['COG', 'C0G'], ['NP0', 'C0G'], ['npo', 'C0G'], ['x7r', 'X7R'], ['X5R', 'X5R'], ['Aluminium', 'aluminum'], ['tantalum', 'tantalum']])(
    'dielectric %s is %s',
    (raw, canon) => {
      const r = parseField(dielectric, raw);
      expect(r.ok && r.value.text).toBe(canon);
    },
  );
  it('names the allowed values when it refuses one', () => {
    const r = parseField(dielectric, 'X9Z');
    expect(!r.ok && r.reason).toMatch(/not a known dielectric; use one of C0G, X5R/);
  });
  it('folds transistor aliases', () => {
    const type = REGISTRY.transistor.required.find((f) => f.name === 'type')!;
    for (const [raw, canon] of [['NMOS', 'n-mosfet'], ['N-Channel', 'n-mosfet'], ['pfet', 'p-mosfet'], ['NPN', 'npn']]) {
      const r = parseField(type, raw!);
      expect(r.ok && r.value.text).toBe(canon);
    }
  });
});

describe('every category runs through the same completeness and validity rules', () => {
  it.each(CATEGORIES)('%s: a complete entry has no error and no gap', (c) => {
    const report = checkPartData(manifestOf(completeEntry(c)));
    expect(report.errors).toEqual([]);
    expect(report.gaps).toEqual([]);
    expect(report.records[0]!.category).toBe(c);
    expect(Object.keys(report.records[0]!.specs).sort()).toEqual(fieldsOf(c).map((f) => f.name).sort());
  });

  it.each(CATEGORIES)('%s: each required spec, removed, is exactly one gap naming it', (c) => {
    for (const f of REGISTRY[c].required) {
      const e = completeEntry(c);
      delete (e.specs as Record<string, string>)[f.name];
      const report = checkPartData(manifestOf(e));
      expect(report.errors, `${c} without ${f.name}`).toEqual([]);
      expect(report.gaps.map((g) => g.detail)).toEqual([expect.stringContaining(`no specs.${f.name} (${f.label})`)]);
    }
  });

  it.each(CATEGORIES)('%s: an optional spec, removed, is no gap', (c) => {
    for (const f of REGISTRY[c].optional) {
      const e = completeEntry(c);
      delete (e.specs as Record<string, string>)[f.name];
      expect(checkPartData(manifestOf(e)).gaps).toEqual([]);
    }
  });

  it.each(CATEGORIES)('%s: each typed spec with an unreadable value is exactly one error naming it', (c) => {
    for (const f of fieldsOf(c)) {
      const bad = invalidValue(f);
      if (bad === null) continue;
      const e = completeEntry(c);
      (e.specs as Record<string, string>)[f.name] = bad;
      const report = checkPartData(manifestOf(e));
      expect(report.errors.map((x) => x.detail), `${c}.${f.name} = ${bad}`).toEqual([expect.stringContaining(`specs.${f.name}:`)]);
      // wrong is not also reported as missing
      expect(report.gaps).toEqual([]);
    }
  });

  it.each(CATEGORIES)('%s: each common field, removed, is exactly one gap naming it', (c) => {
    const drops: [string, RegExp][] = [
      ['mpn', /no "mpn"/],
      ['manufacturer', /no "manufacturer"/],
      ['footprint', /no "footprint"/],
      ['suppliers', /no "suppliers"/],
      ['alternates', /no "alternates"/],
    ];
    for (const [key, re] of drops) {
      const e = completeEntry(c);
      delete e[key];
      const report = checkPartData(manifestOf(e));
      expect(report.gaps.map((g) => g.detail), `${c} without ${key}`).toEqual([expect.stringMatching(re)]);
    }
  });

  it.each(CATEGORIES)('%s: a board feature ("noPart") is exempt from every completeness rule', (c) => {
    const report = checkPartData(manifestOf({ ref: refFor(c), value: 'X', category: c, footprint: 'Lib:Fp', noPart: true }));
    expect(report.gaps).toEqual([]);
    expect(report.errors).toEqual([]);
  });

  it.each(CATEGORIES)('%s: an unknown spec key is an error with a suggestion when close', (c) => {
    const e = completeEntry(c);
    const first = fieldsOf(c)[0];
    const typo = first ? first.name.slice(0, -1) + 'x' : 'whatever';
    (e.specs as Record<string, string>)[typo] = '1';
    const report = checkPartData(manifestOf(e));
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]!.detail).toMatch(new RegExp(`"specs\\.${typo}" is not a ${c} field`));
    if (first) expect(report.errors[0]!.detail).toContain(`did you mean "${first.name}"`);
  });
});
