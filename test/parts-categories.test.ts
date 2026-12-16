import { describe, it, expect } from 'vitest';
import {
  CATEGORIES,
  REGISTRY,
  bareRating,
  categoryFitsPrefix,
  enumValues,
  fieldOf,
  fieldsOf,
  inferCategory,
  parseField,
  requiredFields,
  sameSpec,
  whenOf,
  type FieldSpec,
  type PartCategory,
} from '../src/kicad/parts/categories.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { parseManifest, type PartsManifest } from '../src/kicad/parts/manifest.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs, design D2: one registry drives every category, so
// every test below iterates CATEGORIES rather than naming a few. A category
// added to the registry is covered here without a new test.

/** One kind of part: a category, and the discriminator value that says which of its fields are required. */
type Kind = { name: string; c: PartCategory; d?: string };
const enumOf = (f: FieldSpec): string[] => (f.type.kind === 'enum' ? enumValues(f.type) : []);
const KINDS: Kind[] = CATEGORIES.flatMap((c): Kind[] => {
  const disc = REGISTRY[c].discriminator;
  return disc ? enumOf(fieldOf(c, disc)!).map((d) => ({ name: `${c} [${d}]`, c, d })) : [{ name: c, c }];
});
const kindCases = KINDS.map((k) => [k.name, k] as const);

/** A valid value for a field of this kind of part. */
function validValue(f: FieldSpec, k: Kind): string {
  if (f.name === REGISTRY[k.c].discriminator) return k.d!;
  const when = whenOf(k.c, k.d);
  return when?.restrict?.[f.name]?.[0] ?? when?.shape?.[f.name]?.example ?? f.example;
}

/** A value that field must refuse, or null for free text (which refuses nothing but empty). */
function invalidValue(f: FieldSpec): string | null {
  return f.type.kind === 'text' && !f.type.read ? null : 'banana';
}

/** A refdes whose prefix fits the category. */
function refFor(c: PartCategory): string {
  return `${REGISTRY[c].infer[0] ?? 'ZZ'}1`;
}

/** A complete, valid version 2 entry for one kind of part: every field of its category filled. */
function completeEntry(k: Kind): Record<string, unknown> {
  const { c } = k;
  const specs: Record<string, string> = {};
  for (const f of fieldsOf(c)) specs[f.name] = validValue(f, k);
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
const without = (k: Kind, ...names: string[]): Record<string, unknown> => {
  const e = completeEntry(k);
  for (const n of names) delete (e.specs as Record<string, string>)[n];
  return e;
};

/**
 * Required fields per kind of part, written out from the design's appendix
 * and not read from the registry, so a row lost from the registry fails here.
 */
const REQUIRED: Record<string, string> = {
  'capacitor [mlcc]': 'technology capacitance voltage tolerance dielectric',
  'capacitor [aluminum]': 'technology capacitance voltage tolerance ripple lifetime size polarization',
  'capacitor [polymer]': 'technology capacitance voltage tolerance ripple lifetime polarization',
  'capacitor [tantalum]': 'technology capacitance voltage tolerance cathode case',
  'capacitor [film]': 'technology capacitance voltage tolerance dielectric',
  'capacitor [supercap]': 'technology capacitance voltage tolerance esr lifetime',
  'resistor [general]': 'type resistance tolerance power composition',
  'resistor [array]': 'type resistance tolerance power composition circuit elements',
  'resistor [current-sense]': 'type resistance tolerance power composition terminals tempco',
  'inductor [power]': 'type inductance current isat dcr shielding',
  'inductor [rf]': 'type inductance current srf q',
  'inductor [coupled]': 'type inductance current windings turnsRatio',
  'inductor [common-mode]': 'type inductance current lines impedance',
  ferrite: 'impedance current dcr',
  'diode [rectifier]': 'type voltage current',
  'diode [schottky]': 'type voltage current forwardVoltage leakage',
  'diode [zener]': 'type voltage current zenerVoltage tolerance power',
  'diode [tvs]': 'type voltage current standoff breakdown clamp peakPower polarity',
  'diode [switching]': 'type voltage current trr',
  'diode [bridge]': 'type voltage current',
  ...Object.fromEntries(['red', 'orange', 'amber', 'yellow', 'green', 'blue', 'ir', 'uv'].map((x) => [`led [${x}]`, 'color forwardVoltage current wavelength'])),
  'led [white]': 'color forwardVoltage current cct',
  'led [rgb]': 'color forwardVoltage current topology',
  ...Object.fromEntries(['n-mosfet', 'p-mosfet'].map((x) => [`transistor [${x}]`, 'type voltage current pinMap rdsOn vgsTh'])),
  ...Object.fromEntries(['npn', 'pnp'].map((x) => [`transistor [${x}]`, 'type voltage current pinMap hfe'])),
  ...Object.fromEntries(['n-jfet', 'p-jfet', 'igbt'].map((x) => [`transistor [${x}]`, 'type voltage current pinMap'])),
  'transistor [digital]': 'type voltage current pinMap r1 r2',
  ic: '',
  'crystal [crystal]': 'type frequency loadCapacitance tolerance esr mode',
  'crystal [resonator]': 'type frequency builtInCaps',
  ...Object.fromEntries(['xo', 'tcxo', 'ocxo', 'mems'].map((x) => [`oscillator [${x}]`, 'type frequency supplyRange output pin1'])),
  'oscillator [vcxo]': 'type frequency supplyRange output pin1 pullRange',
  connector: 'series positions rows pitch orientation',
  'switch [tactile]': 'type force height',
  'switch [slide]': 'type positions form',
  'switch [dip]': 'type positions form',
  'switch [rotary]': 'type',
  relay: 'coilVoltage form',
  'fuse [fuse]': 'type current speed breakingCapacity',
  'fuse [resettable]': 'type holdCurrent tripCurrent',
  'thermistor [ntc]': 'type resistance tolerance bValue',
  'thermistor [ptc]': 'type resistance tolerance',
  varistor: 'acVoltage varistorVoltage surgeCurrent energy',
  optocoupler: 'output channels ctr isolation',
  buzzer: 'type drive voltage frequency',
  battery: 'chemistry size voltage',
  module: '',
  mechanical: '',
  other: '',
};

function manifestOf(...parts: Record<string, unknown>[]): PartsManifest {
  const { manifest, findings } = parseManifest(flatJson({ version: 2, parts }));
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

  it.each(CATEGORIES)('%s: the discriminator is a required enum, every `when` value is one of its values, once, and every named field exists', (c) => {
    const spec = REGISTRY[c];
    const disc = spec.discriminator;
    if (spec.when) expect(disc, `${c} has "when" rows`).toBeDefined();
    if (disc) expect(spec.required.find((f) => f.name === disc)?.type.kind, `${c}.${disc}`).toBe('enum');
    const legal = disc ? enumOf(fieldOf(c, disc)!) : [];
    const named = (spec.when ?? []).flatMap((w) => [...w.is]);
    expect(named.filter((v) => !legal.includes(v))).toEqual([]);
    expect(new Set(named).size).toBe(named.length);
    for (const w of spec.when ?? []) {
      for (const n of [...(w.require ?? []), ...Object.keys(w.restrict ?? {}), ...Object.keys(w.shape ?? {})]) expect(fieldOf(c, n), `${c}.${n}`).toBeDefined();
      for (const [n, allowed] of Object.entries(w.restrict ?? {})) expect(allowed.filter((v) => !enumOf(fieldOf(c, n)!).includes(v))).toEqual([]);
    }
    for (const v of spec.negative ?? []) expect(legal).toContain(v);
    for (const n of [...(spec.oneOf ?? []), ...(spec.when ?? []).flatMap((w) => w.oneOf ?? [])].flat()) expect(fieldOf(c, n), `${c}.${n}`).toBeDefined();
  });

  it.each(CATEGORIES)('%s: every example is a value its own field reads, and a substitutes list names real values', (c) => {
    for (const f of fieldsOf(c)) {
      const r = parseField(f, f.example);
      expect(r.ok, `${c}.${f.name} "${f.example}"`).toBe(true);
      if (typeof f.rule === 'object') {
        const pairs = Object.entries(f.rule.substitutes).flatMap(([from, to]) => [from, ...to]);
        expect(pairs.filter((v) => !enumOf(f).includes(v)), `${c}.${f.name}`).toEqual([]);
      }
    }
  });

  it('requires exactly the fields the design lists, for every kind of part', () => {
    const got = Object.fromEntries(KINDS.map((k) => [k.name, requiredFields(k.c, k.d).map((f) => f.name).join(' ')]));
    expect(got).toEqual(REQUIRED);
  });
});

describe('category inference and prefix fit', () => {
  it.each([
    ['R', 'resistor'], ['RN', 'resistor'], ['C', 'capacitor'], ['L', 'inductor'], ['FB', 'ferrite'], ['D', 'diode'], ['LED', 'led'],
    ['Q', 'transistor'], ['U', 'ic'], ['IC', 'ic'], ['Y', 'crystal'], ['OSC', 'oscillator'], ['J', 'connector'], ['P', 'connector'],
    ['SW', 'switch'], ['K', 'relay'], ['RT', 'thermistor'], ['TH', 'thermistor'], ['BZ', 'buzzer'], ['LS', 'buzzer'], ['F', 'fuse'], ['BT', 'battery'], ['H', 'mechanical'], ['TP', 'mechanical'], ['r', 'resistor'],
  ])('prefix %s infers %s', (p, c) => {
    expect(inferCategory(p)).toBe(c);
  });

  it.each(['X', 'ZZ', 'RV', 'M', ''])('prefix %j infers nothing (ambiguous or unknown)', (p) => {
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
    expect(categoryFitsPrefix('thermistor', 'R')).toBe(true);
    expect(categoryFitsPrefix('varistor', 'RV')).toBe(true);
    expect(categoryFitsPrefix('optocoupler', 'U')).toBe(true);
    expect(categoryFitsPrefix('module', 'U')).toBe(true);
    expect(categoryFitsPrefix('relay', 'C')).toBe(false);
    expect(categoryFitsPrefix('other', 'R')).toBe(true);
    expect(categoryFitsPrefix('other', 'C')).toBe(true);
    expect(categoryFitsPrefix('capacitor', 'ZZ')).toBe(true);
  });
});

describe('enum fields fold their aliases', () => {
  const dielectric = fieldOf('capacitor', 'dielectric')!;
  it.each([['C0G', 'C0G'], ['COG', 'C0G'], ['NP0', 'C0G'], ['npo', 'C0G'], ['x7r', 'X7R'], ['X5R', 'X5R']])(
    'dielectric %s is %s',
    (raw, canon) => {
      const r = parseField(dielectric, raw);
      expect(r.ok && r.value.text).toBe(canon);
    },
  );
  it.each([['Aluminium', 'aluminum'], ['electrolytic', 'aluminum'], ['ceramic', 'mlcc'], ['EDLC', 'supercap']])('technology %s is %s', (raw, canon) => {
    const r = parseField(fieldOf('capacitor', 'technology')!, raw);
    expect(r.ok && r.value.text).toBe(canon);
  });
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

describe('field shapes', () => {
  const read = (c: PartCategory, name: string, raw: string): string | null => {
    const r = parseField(fieldOf(c, name)!, raw);
    return r.ok ? r.value.text : null;
  };
  it.each([
    ['capacitor', 'size', '8 × 10.0 mm', '8x10mm'], ['capacitor', 'size', '8x10', null],
    ['capacitor', 'case', '3528-21', '3528-21'], ['capacitor', 'case', 'B', null],
    ['transistor', 'pinMap', '3=d, 1=G,2=S', '1=G,2=S,3=D'], ['transistor', 'pinMap', '1=G,1=S', null], ['transistor', 'pinMap', 'GSD', null],
    ['inductor', 'turnsRatio', '1 : 2.50', '1:2.5'], ['inductor', 'turnsRatio', '1:0', null],
  ] as [PartCategory, string, string, string | null][])('%s.%s %j reads as %j', (c, name, raw, want) => {
    expect(read(c, name, raw)).toBe(want);
  });
});

describe('a rating that depends on its test conditions', () => {
  const rds = fieldOf('transistor', 'rdsOn')!;
  const ripple = fieldOf('capacitor', 'ripple')!;
  const reason = (f: FieldSpec, raw: string): string => {
    const r = parseField(f, raw);
    if (r.ok) throw new Error(`expected "${raw}" to be refused`);
    return r.reason;
  };
  const value = (f: FieldSpec, raw: string) => {
    const r = parseField(f, raw);
    if (!r.ok) throw new Error(r.reason);
    return r.value;
  };

  it('reads the rating and each condition, in either order', () => {
    expect(value(rds, '45mΩ @ 4.5V')).toMatchObject({ value: 0.045, conditions: [{ value: 4.5 }] });
    const a = value(ripple, '1.2A @ 100kHz, 105°C');
    expect(a).toMatchObject({ value: 1.2, conditions: [{ value: 100e3 }, { value: 105 }] });
    expect(value(ripple, '1200mA@105 ℃,0.1MHz').conditions!.map((c) => c.value)).toEqual([100e3, 105]);
    expect(value(fieldOf('diode', 'peakPower')!, '400W @ 10/1000µs').conditions![0]!.text).toBe('10/1000us');
    expect(value(fieldOf('thermistor', 'bValue')!, '3950K @ 25/85°C').conditions![0]!.text).toBe('25/85');
  });

  it('refuses a bare rating and gives the exact rewrite, keeping the number', () => {
    expect(reason(rds, '38mΩ')).toBe('on-resistance needs its gate voltage, like "38mΩ @ 4.5V"');
    expect(reason(rds, '38mΩ @')).toContain('needs its gate voltage');
  });

  it('refuses a missing, foreign, repeated or malformed condition', () => {
    expect(reason(ripple, '1.2A @ 100kHz')).toMatch(/also needs its temperature/);
    expect(reason(rds, '45mΩ @ 2A')).toMatch(/"2A" is not a condition of on-resistance/);
    expect(reason(rds, '45mΩ @ 4.5V, 10V')).toMatch(/"10V" is not a condition/);
    expect(reason(rds, '45mΩ @ 4.5V @ 10V')).toMatch(/more than one "@"/);
    expect(reason(rds, '45V @ 4.5V')).toMatch(/not a resistance/);
  });

  it('knows a bare rating when it sees one, for the import\'s note', () => {
    expect(bareRating(rds, '45mΩ')?.value).toBe(0.045);
    expect(bareRating(rds, '45V')).toBeNull();
    expect(bareRating(fieldOf('resistor', 'resistance')!, '10k')).toBeNull();
  });

  it('two readings are the same only with the same conditions', () => {
    expect(sameSpec(value(rds, '45mΩ @ 4.5V'), value(rds, '0.045Ω @ 4500mV'))).toBe(true);
    expect(sameSpec(value(rds, '45mΩ @ 4.5V'), value(rds, '45mΩ @ 10V'))).toBe(false);
    const supply = fieldOf('ic', 'supplyRange')!;
    expect(sameSpec(value(supply, '1.8V..3.6V'), value(supply, '1.8 to 3.6V'))).toBe(true);
    expect(sameSpec(value(supply, '1.8V..3.6V'), value(supply, '1.8V..5V'))).toBe(false);
  });
});

describe('every category runs through the same completeness and validity rules', () => {
  it.each(kindCases)('%s: a complete entry has no error and no gap', (_n, k) => {
    const report = checkPartData(manifestOf(completeEntry(k)));
    expect(report.errors).toEqual([]);
    expect(report.gaps).toEqual([]);
    expect(report.records[0]!.category).toBe(k.c);
    expect(Object.keys(report.records[0]!.specs).sort()).toEqual(fieldsOf(k.c).map((f) => f.name).sort());
  });

  it.each(kindCases)('%s: each required spec, removed, is exactly one gap naming it', (_n, k) => {
    const disc = REGISTRY[k.c].discriminator;
    for (const f of requiredFields(k.c, k.d)) {
      // without its discriminator a part is asked for that, and for nothing that depends on it
      const e = without(k, f.name);
      if (f.name === REGISTRY[k.c].primary) {
        // the rating is read from "value", so it is missing only when that says none
        expect(checkPartData(manifestOf(e)).gaps, `${k.name} rated by its value`).toEqual([]);
        e.value = 'PART-X';
      }
      const report = checkPartData(manifestOf(e));
      expect(report.errors, `${k.name} without ${f.name}`).toEqual([]);
      expect(report.gaps.map((g) => g.detail)).toEqual([expect.stringContaining(`no specs.${f.name} (${f.label})`)]);
    }
    if (disc) {
      const only = { ...completeEntry(k), specs: {}, value: 'X' };
      expect(checkPartData(manifestOf(only)).gaps).toHaveLength(REGISTRY[k.c].required.length + (REGISTRY[k.c].oneOf?.length ?? 0));
    }
  });

  it.each(kindCases)('%s: a spec it does not require, removed, is no gap', (_n, k) => {
    const needed = new Set(requiredFields(k.c, k.d).map((f) => f.name));
    for (const f of fieldsOf(k.c)) if (!needed.has(f.name)) expect(checkPartData(manifestOf(without(k, f.name))).gaps, f.name).toEqual([]);
  });

  it.each(kindCases)('%s: each typed spec with an unreadable value is exactly one error naming it', (_n, k) => {
    for (const f of fieldsOf(k.c)) {
      const bad = invalidValue(f);
      if (bad === null) continue;
      const e = completeEntry(k);
      (e.specs as Record<string, string>)[f.name] = bad;
      const report = checkPartData(manifestOf(e));
      expect(report.errors.map((x) => x.detail), `${k.name}.${f.name}`).toEqual([expect.stringContaining(`specs.${f.name}:`)]);
      // wrong is not also reported as missing
      expect(report.gaps).toEqual([]);
    }
  });

  it('a relay needs an AC or a DC contact rating, either one', () => {
    const k = KINDS.find((x) => x.c === 'relay')!;
    expect(checkPartData(manifestOf(without(k, 'contactRatingAc'))).gaps).toEqual([]);
    expect(checkPartData(manifestOf(without(k, 'contactRatingDc'))).gaps).toEqual([]);
    expect(checkPartData(manifestOf(without(k, 'contactRatingAc', 'contactRatingDc'))).gaps.map((g) => g.detail)).toEqual([
      expect.stringContaining('no specs.contactRatingAc or specs.contactRatingDc; a relay needs at least one'),
    ]);
  });

  it('refuses a value that belongs to another kind of the category', () => {
    const cap = (d: string, specs: Record<string, string>) => {
      const e = completeEntry(KINDS.find((x) => x.name === `capacitor [${d}]`)!);
      Object.assign(e.specs as object, specs);
      return checkPartData(manifestOf(e)).errors.map((x) => x.detail);
    };
    expect(cap('mlcc', { dielectric: 'PET' })).toEqual([expect.stringContaining('PET is not a dielectric of technology mlcc; use one of C0G')]);
    expect(cap('film', { dielectric: 'X7R' })).toEqual([expect.stringContaining('X7R is not a dielectric of technology film; use one of PP')]);
    expect(cap('tantalum', { case: '1206' })).toEqual([expect.stringContaining('"1206" is not a case of technology tantalum; write it like 3528-21')]);
  });

  it.each(kindCases)('%s: each common field, removed, is exactly one gap naming it', (_n, k) => {
    const drops: [string, RegExp][] = [
      ['mpn', /no "mpn"/],
      ['manufacturer', /no "manufacturer"/],
      ['footprint', /no "footprint"/],
      ['suppliers', /no "suppliers"/],
      ['alternates', /no "alternates"/],
    ];
    for (const [key, re] of drops) {
      const e = completeEntry(k);
      delete e[key];
      const report = checkPartData(manifestOf(e));
      expect(report.gaps.map((g) => g.detail), `${k.name} without ${key}`).toEqual([expect.stringMatching(re)]);
    }
  });

  it.each(CATEGORIES)('%s: a board feature ("noPart") is exempt from every completeness rule', (c) => {
    const report = checkPartData(manifestOf({ ref: refFor(c), value: 'X', footprint: 'Lib:Fp', noPart: true }));
    expect(report.gaps).toEqual([]);
    expect(report.errors).toEqual([]);
  });

  it.each(kindCases)('%s: an unknown spec key is an error with a suggestion when close', (_n, k) => {
    const e = completeEntry(k);
    const first = fieldsOf(k.c)[0];
    const typo = first ? first.name.slice(0, -1) + 'x' : 'whatever';
    (e.specs as Record<string, string>)[typo] = '1';
    const report = checkPartData(manifestOf(e));
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]!.detail).toMatch(new RegExp(`"specs\\.${typo}" is not a ${k.c} field`));
    if (first) expect(report.errors[0]!.detail).toContain(`did you mean "${first.name}"`);
  });
});
