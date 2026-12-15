import { describe, it, expect } from 'vitest';
import { parseQuantity, parsePercent, parsePpm, sameQuantity, type Unit } from '../src/kicad/parts/units.js';

// add-structured-part-specs, design D3: the one reader for ratings. It must
// read every notation a real BOM uses, and refuse (never guess) anything a
// case slip or a legacy convention makes ambiguous.

const ok = (text: string, unit: Unit): number => {
  const r = parseQuantity(text, unit);
  if (!r.ok) throw new Error(`expected "${text}" (${unit}) to parse: ${r.reason}`);
  return r.value.value;
};
const refused = (text: string, unit: Unit): string => {
  const r = parseQuantity(text, unit);
  if (r.ok) throw new Error(`expected "${text}" (${unit}) to be refused, got ${r.value.value}`);
  return r.reason;
};

describe('parseQuantity: accepted notations', () => {
  const cases: [string, Unit, number][] = [
    // capacitance
    ['10uF', 'F', 10e-6], ['10µF', 'F', 10e-6], ['10μF', 'F', 10e-6], ['10 uF', 'F', 10e-6], ['100nF', 'F', 100e-9],
    ['100n', 'F', 100e-9], ['2n2', 'F', 2.2e-9], ['4n7F', 'F', 4.7e-9], ['4.7pF', 'F', 4.7e-12], ['1mF', 'F', 1e-3],
    ['10UF', 'F', 10e-6], ['100NF', 'F', 100e-9], ['22PF', 'F', 22e-12], ['0.1uF', 'F', 0.1e-6], ['.1uF', 'F', 0.1e-6], ['1F', 'F', 1],
    // resistance
    ['10k', 'Ω', 10e3], ['10K', 'Ω', 10e3], ['4K7', 'Ω', 4700], ['4k7', 'Ω', 4700], ['4R7', 'Ω', 4.7], ['0R', 'Ω', 0], ['0', 'Ω', 0],
    ['100', 'Ω', 100], ['100R', 'Ω', 100], ['1M', 'Ω', 1e6], ['1MEG', 'Ω', 1e6], ['1Meg', 'Ω', 1e6], ['2M2', 'Ω', 2.2e6],
    ['10Ω', 'Ω', 10], ['10Ω', 'Ω', 10], ['10 ohm', 'Ω', 10], ['10 ohms', 'Ω', 10], ['10kΩ', 'Ω', 10e3], ['10m', 'Ω', 10e-3], ['1G', 'Ω', 1e9],
    // inductance
    ['10uH', 'H', 10e-6], ['4.7mH', 'H', 4.7e-3], ['100n', 'H', 100e-9], ['2u2', 'H', 2.2e-6],
    // voltage, current, power, frequency
    ['25V', 'V', 25], ['3V3', 'V', 3.3], ['1V8', 'V', 1.8], ['1kV', 'V', 1000], ['500mV', 'V', 0.5], ['25v', 'V', 25],
    ['500mA', 'A', 0.5], ['500ma', 'A', 0.5], ['2A', 'A', 2], ['1A5', 'A', 1.5], ['100uA', 'A', 100e-6], ['10nA', 'A', 10e-9],
    ['0.1W', 'W', 0.1], ['1/4W', 'W', 0.25], ['1/8 W', 'W', 0.125], ['0W25', 'W', 0.25], ['250mW', 'W', 0.25],
    ['16MHz', 'Hz', 16e6], ['16MHZ', 'Hz', 16e6], ['16 MHz', 'Hz', 16e6], ['32.768kHz', 'Hz', 32768], ['2.4GHz', 'Hz', 2.4e9], ['50Hz', 'Hz', 50],
  ];
  it.each(cases)('%s as %s is %d', (text, unit, expected) => {
    expect(sameQuantity(ok(text, unit), expected)).toBe(true);
  });

  it('gives exact decimal values for small prefixes (no 9.999e-6 for 10u)', () => {
    expect(ok('10uF', 'F')).toBe(1e-5);
    expect(ok('100nF', 'F')).toBe(1e-7);
    expect(ok('10uH', 'H')).toBe(1e-5);
  });
});

describe('parseQuantity: refused, never guessed', () => {
  it('refuses M on a capacitance (SI mega vs legacy micro differ by 10^12)', () => {
    expect(refused('1MF', 'F')).toMatch(/ambiguous.*legacy/);
    expect(refused('10M', 'F')).toMatch(/ambiguous|no unit/);
    expect(refused('10MFD', 'F')).toMatch(/not a capacitance/);
    expect(refused('10mfd', 'F')).toMatch(/not a capacitance/);
  });

  it('refuses a prefix a case slip would produce: megaamps, megavolts, millihertz', () => {
    expect(refused('10MA', 'A')).toMatch(/prefix "M" is not used for a current/);
    expect(refused('5MV', 'V')).toMatch(/prefix "M"/);
    expect(refused('16mhz', 'Hz')).toMatch(/prefix "m" is not used for a frequency/);
    expect(refused('16mHz', 'Hz')).toMatch(/prefix "m"/);
    expect(refused('1MW', 'W')).toMatch(/prefix "M"/);
    expect(refused('1kA', 'A')).toMatch(/prefix "k"/);
  });

  it('refuses a bare number where convention does not fix the unit', () => {
    for (const [t, u] of [['25', 'V'], ['100', 'F'], ['10', 'H'], ['2', 'A'], ['16', 'Hz'], ['0.25', 'W']] as [string, Unit][]) {
      expect(refused(t, u)).toMatch(/no unit/);
    }
  });

  it('refuses a prefix-only voltage, current or frequency ("10k" is not 10kV)', () => {
    expect(refused('10k', 'V')).toMatch(/no unit/);
    expect(refused('500m', 'A')).toMatch(/no unit/);
    expect(refused('16M', 'Hz')).toMatch(/no unit/);
    expect(refused('1m', 'F')).toMatch(/ambiguous/);
  });

  it('gives base-unit values without float dust, so the --json view reads as written', () => {
    expect(ok('2n2', 'F')).toBe(2.2e-9);
    expect(ok('4.7uF', 'F')).toBe(4.7e-6);
    expect(ok('0.1uF', 'F')).toBe(1e-7);
    expect(ok('33pF', 'F')).toBe(3.3e-11);
  });

  it('applies the unit rule to RKM too: "4K7" is a resistance, never 4.7kV or 4.7kA', () => {
    expect(refused('4K7', 'V')).toMatch(/no unit/);
    expect(refused('1k5', 'A')).toMatch(/no unit|prefix "k"/);
    expect(refused('2M2', 'Hz')).toMatch(/no unit/);
    expect(ok('3V3', 'V')).toBe(3.3);
    expect(ok('1k5V', 'V')).toBe(1500);
  });

  it('checks the unit and the prefix of an RKM value as it does a plain one', () => {
    expect(refused('4n7H', 'F')).toMatch(/not a capacitance \(unit "H"\)/);
    expect(refused('4K7V', 'Ω')).toMatch(/not a resistance \(unit "V"\)/);
    expect(refused('1k5A', 'A')).toMatch(/prefix "k" is not used for a current/);
    expect(refused('1M5F', 'F')).toMatch(/ambiguous.*legacy/);
  });

  it('reads RKM "R" only for ohms (an inductor "4R7" is maker-specific)', () => {
    expect(refused('4R7', 'H')).toMatch(/not an inductance/);
    expect(refused('4R7', 'F')).toMatch(/not a capacitance/);
  });

  it('refuses the wrong unit, a sign, lists, decimal commas, and junk', () => {
    expect(refused('10uF', 'H')).toMatch(/not an inductance/);
    expect(refused('25V', 'A')).toMatch(/not a current/);
    expect(refused('-5V', 'V')).toMatch(/no sign/);
    expect(refused('±5V', 'V')).toMatch(/no sign/);
    expect(refused('10uF 25V', 'F')).toMatch(/not a capacitance/);
    expect(refused('1,5uF', 'F')).toMatch(/not a capacitance/);
    expect(refused('', 'F')).toMatch(/empty/);
    expect(refused('   ', 'V')).toMatch(/empty/);
    expect(refused('abc', 'V')).toMatch(/not a voltage/);
    expect(refused('1e-6F', 'F')).toMatch(/not a capacitance/);
    expect(refused('1/0W', 'W')).toMatch(/not a power/);
    expect(refused('1/4', 'W')).toMatch(/not a power/);
  });

  it('never throws and never returns a non-finite value, whatever the input', () => {
    const alphabet = '0123456789.,/+-±µuUmMkKgGnNpPRrFfHhVvAaWwzZ ΩΩ%eE';
    let seed = 12345;
    const rand = (): number => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const units: Unit[] = ['Ω', 'F', 'H', 'V', 'A', 'W', 'Hz'];
    for (let i = 0; i < 5000; i++) {
      const len = 1 + Math.floor(rand() * 8);
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
      for (const u of units) {
        const r = parseQuantity(s, u);
        if (r.ok) {
          expect(Number.isFinite(r.value.value)).toBe(true);
          expect(r.value.value).toBeGreaterThanOrEqual(0);
        } else expect(typeof r.reason).toBe('string');
      }
      expect(() => parsePercent(s)).not.toThrow();
      expect(() => parsePpm(s)).not.toThrow();
    }
  });
});

describe('tolerances', () => {
  it.each([
    ['1%', 1], ['±1%', 1], ['+/-1%', 1], ['+-1%', 1], ['± 0.5 %', 0.5], ['10%', 10], ['+80/-20%', 80], ['+80%/-20%', 80], ['-20%/+80%', 80],
  ])('percent %s is %d', (t, v) => {
    const r = parsePercent(t);
    expect(r.ok && r.value).toBe(v);
  });

  it.each(['5', '-5%', '150%', '+150/-20%', '1 ppm', '+5/+5%', '', 'tight'])('percent refuses %j', (t) => {
    expect(parsePercent(t).ok).toBe(false);
  });

  it.each([['±20ppm', 20], ['20ppm', 20], ['10 PPM', 10], ['+/-30 ppm', 30]])('ppm %s is %d', (t, v) => {
    const r = parsePpm(t);
    expect(r.ok && r.value).toBe(v);
  });

  it.each(['20', '20%', 'ppm'])('ppm refuses %j', (t) => {
    expect(parsePpm(t).ok).toBe(false);
  });
});

describe('sameQuantity', () => {
  it('absorbs float dust but not real differences', () => {
    expect(sameQuantity(2.2e-9, 2.2000000000000003e-9)).toBe(true);
    expect(sameQuantity(0, 0)).toBe(true);
    expect(sameQuantity(10e-6, 1e-6)).toBe(false);
    expect(sameQuantity(4700, 4700.1)).toBe(false);
  });
});
