import { describe, it, expect } from 'vitest';
import { CATEGORIES, enumValues, fieldOf, fieldsOf, parseField, type FieldSpec, type PartCategory } from '../src/kicad/parts/categories.js';
import { compareSpec, type Comparison } from '../src/kicad/parts/compare.js';
import { TEMP_RANGE, QUALIFICATION_SET } from '../src/kicad/parts/data.js';
import { canonicalManufacturer, lookalikeKey, mpnKey, sameManufacturer } from '../src/kicad/parts/manufacturers.js';

// add-structured-part-specs, design D13 to D15: may this value stand in for
// that one, who makes the part, and which part an MPN names.

const read = (f: FieldSpec, raw: string) => {
  const r = parseField(f, raw);
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const cmp = (f: FieldSpec, original: string, substitute: string): Comparison => compareSpec(f, read(f, original), read(f, substitute));
const field = (c: PartCategory, n: string): FieldSpec => fieldOf(c, n)!;

describe('compareSpec: each rule', () => {
  it.each([
    // eq
    ['resistor', 'resistance', '4K7', '4.7k', 'match'], ['resistor', 'resistance', '4K7', '4.8k', 'mismatch'],
    ['connector', 'positions', '4', '5', 'mismatch'], ['connector', 'series', 'PH', 'ph', 'match'], ['connector', 'gender', 'plug', 'male', 'match'],
    // atLeast
    ['capacitor', 'voltage', '25V', '50V', 'match'], ['capacitor', 'voltage', '25V', '25 V', 'match'], ['capacitor', 'voltage', '25V', '16V', 'mismatch'],
    // atMost
    ['resistor', 'tolerance', '1%', '0.5%', 'match'], ['resistor', 'tolerance', '1%', '±1%', 'match'], ['resistor', 'tolerance', '1%', '5%', 'mismatch'],
    // contains
    ['ic', 'supplyRange', '2.7V..3.6V', '1.8V..5.5V', 'match'], ['ic', 'supplyRange', '2.7V..3.6V', '2.7V..3.6V', 'match'],
    ['ic', 'supplyRange', '2.7V..3.6V', '3V..5.5V', 'mismatch'], ['ic', 'supplyRange', '2.7V..3.6V', '1.8V..3.3V', 'mismatch'],
    ['resistor', 'features', 'anti-sulfur', 'pulse, Anti-Sulfur', 'match'], ['resistor', 'features', 'anti-sulfur, pulse', 'pulse', 'mismatch'],
    // conditioned, under one set of conditions
    ['transistor', 'rdsOn', '45mΩ @ 4.5V', '30mΩ @ 4500mV', 'match'], ['transistor', 'rdsOn', '45mΩ @ 4.5V', '60mΩ @ 4.5V', 'mismatch'],
    // and under another: a better and a worse number are both unknown
    ['transistor', 'rdsOn', '45mΩ @ 4.5V', '30mΩ @ 10V', 'unknown'], ['transistor', 'rdsOn', '45mΩ @ 4.5V', '60mΩ @ 10V', 'unknown'],
    ['inductor', 'isat', '3A @ 30%', '3.2A @ 10%', 'unknown'],
  ] as [PartCategory, string, string, string, string][])('%s.%s: %s replaced by %s is a %s', (c, n, a, b, want) => {
    expect(cmp(field(c, n), a, b).result).toBe(want);
  });

  it.each([
    ['capacitor', 'dielectric', 'X7R', 'C0G'], ['capacitor', 'dielectric', 'X5R', 'X7R'], ['capacitor', 'polarization', 'polar', 'bipolar'],
    ['capacitor', 'safetyClass', 'X2', 'Y2'], ['inductor', 'shielding', 'unshielded', 'shielded'], ['capacitor', 'softTermination', 'no', 'yes'],
  ] as [PartCategory, string, string, string][])('%s.%s: %s may be replaced by %s, never the reverse', (c, n, a, b) => {
    expect(cmp(field(c, n), a, b)).toEqual({ result: 'match' });
    expect(cmp(field(c, n), b, a)).toEqual({ result: 'mismatch', reason: `${a} may not replace ${b}` });
  });

  it('gives the reason a person needs', () => {
    expect(cmp(field('capacitor', 'voltage'), '25V', '16V').reason).toBe('16V is less than 25V');
    expect(cmp(field('resistor', 'tolerance'), '1%', '5%').reason).toBe('5% is more than 1%');
    expect(cmp(TEMP_RANGE, '-40°C..105°C', '0°C..70°C').reason).toBe('0°C..70°C does not cover -40°C..105°C');
    expect(cmp(QUALIFICATION_SET, 'UL, VDE', 'UL').reason).toBe('it lacks VDE');
  });
});

describe('compareSpec: every field of every category', () => {
  const all = CATEGORIES.flatMap((c) => fieldsOf(c).map((f) => [`${c}.${f.name}`, f] as const));
  it.each(all)('%s: a value replaces itself, and a missing side is unknown, never a match', (_n, f) => {
    const v = read(f, f.example);
    expect(compareSpec(f, v, v)).toEqual({ result: 'match' });
    for (const [a, b] of [[v, undefined], [undefined, v], [undefined, undefined]] as const) expect(compareSpec(f, a, b).result).toBe('unknown');
  });

  it('a substitutes list never lets two values replace each other', () => {
    for (const [name, f] of all) {
      if (typeof f.rule !== 'object' || f.type.kind !== 'enum') continue;
      const ok = (a: string, b: string): boolean => cmp(f, a, b).result === 'match';
      for (const a of enumValues(f.type)) for (const b of enumValues(f.type)) if (a !== b) expect(ok(a, b) && ok(b, a), `${name}: ${a} and ${b}`).toBe(false);
    }
  });
});

describe('manufacturer names', () => {
  it.each([
    ['TI', 'Texas Instruments'], ['Linear Technology', 'Analog Devices'], ['Maxim Integrated', 'ADI'], ['Analog Devices Inc./Maxim Integrated', 'Analog Devices Inc.'],
    ['ON Semiconductor', 'onsemi'], ['Fairchild', 'onsemi'], ['Atmel', 'Microchip'], ['International Rectifier', 'Infineon'], ['Zetex', 'Diodes Inc.'],
    ['Wurth Elektronik', 'Würth Elektronik'], ['YAGEO', 'Yageo'], ['Murata Manufacturing Co., Ltd.', 'Murata'], ['Murata Manufacturing Co.,Ltd', 'Murata Electronics'],
    ['Murata Manufacturing Co.Ltd', 'Murata'], ['Nexperia USA Inc.', 'Nexperia'], ['NXP USA Inc.', 'NXP'], ['Acme Parts, Inc.', 'ACME PARTS'], ['Acme Co., Ltd.', 'Acme'],
  ])('%s is %s', (a, b) => {
    expect(sameManufacturer(a, b)).toBe(true);
  });
  it.each([['Nexperia', 'NXP'], ['Nexperia', 'onsemi'], ['Vishay', 'Yageo'], ['Acme', 'Acme Parts'], ['嘉立创', '村田']])('%s is not %s', (a, b) => {
    expect(sameManufacturer(a, b)).toBe(false);
  });
  it('keeps a name it does not know as written', () => {
    expect(canonicalManufacturer(' Shenzhen Foo Co., Ltd. ')).toBe('Shenzhen Foo Co., Ltd.');
  });
});

describe('MPN keys', () => {
  it('folds case, width and spacing, and nothing that tells parts apart', () => {
    expect(mpnKey(' cl21a106 kaynnne ')).toBe('CL21A106KAYNNNE');
    expect(mpnKey('ＢＡＴ５４')).toBe('BAT54');
    expect(mpnKey('TPS2829DBVR')).not.toBe(mpnKey('TPS2829DBV'));
    expect(mpnKey('BAT54O')).not.toBe(mpnKey('BAT540'));
    expect(lookalikeKey('BAT54O')).toBe(lookalikeKey('BAT540'));
    expect(lookalikeKey('LM1117')).toBe(lookalikeKey('IM11I7'));
  });
});
