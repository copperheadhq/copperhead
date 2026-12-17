import { describe, it, expect } from 'vitest';
import { parseQuantity, parsePercent, parsePpm, parseCount, parseRange, sameQuantity, type Unit } from '../src/kicad/parts/units.js';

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
    ['0.1W', 'W', 0.1], ['1/4W', 'W', 0.25], ['1/8 W', 'W', 0.125], ['0W25', 'W', 0.25], ['250mW', 'W', 0.25], ['100uW', 'W', 100e-6],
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
    expect(refused('1M5A', 'A')).toMatch(/prefix "M" is not used for a current/);
    expect(refused('1M5F', 'F')).toMatch(/ambiguous.*legacy/);
  });

  it.each([
    ['R47', 'Ω', 0.47], ['R047', 'Ω', 0.047], ['R1', 'Ω', 0.1], ['r22', 'Ω', 0.22], ['R47Ω', 'Ω', 0.47], ['K47', 'Ω', 470],
    ['n47', 'F', 0.47e-9], ['u47', 'F', 0.47e-6], ['u1', 'H', 0.1e-6],
  ] as [string, Unit, number][])('reads a leading-letter RKM %s as %s', (text, unit, expected) => {
    expect(sameQuantity(ok(text, unit), expected)).toBe(true);
  });

  it('applies the RKM unit and prefix rules to a leading letter too', () => {
    expect(refused('K47', 'V')).toMatch(/no unit/);
    expect(refused('V5', 'V')).toBeTruthy();
    expect(refused('W25', 'W')).toBeTruthy();
    expect(refused('R47', 'H')).toMatch(/not an inductance/);
    expect(refused('R47', 'V')).toMatch(/not a voltage|no unit/);
    expect(refused('M47F', 'F')).toMatch(/ambiguous.*legacy/);
    expect(refused('R47V', 'Ω')).toMatch(/not a resistance \(unit "V"\)/);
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
    const units: Unit[] = ['Ω', 'F', 'H', 'V', 'A', 'W', 'Hz', 'Vac', '°C', 'K', 's', 'h', 'J', 'C', 'mm', 'nm', 'N', 'cd', 'dB', 'deg', 'Ah', 'ppm/°C²', 'ratio%', 'number'];
    for (let i = 0; i < 5000; i++) {
      const len = 1 + Math.floor(rand() * 8);
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
      for (const u of units) {
        const r = parseQuantity(s, u);
        if (r.ok) {
          expect(Number.isFinite(r.value.value)).toBe(true);
          if (u !== '°C') expect(r.value.value).toBeGreaterThanOrEqual(0);
        } else expect(typeof r.reason).toBe('string');
      }
      for (const t of [s, `${s}..${s}`, `-40..${s}`, `1 to ${s}V`]) {
        for (const u of ['V', '°C'] as Unit[]) {
          const r = parseRange(t, u);
          if (r.ok) expect(r.value.min).toBeLessThanOrEqual(r.value.max);
        }
      }
      expect(() => parseCount(s)).not.toThrow();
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

describe('units read from a list of spellings', () => {
  it.each([
    ['275Vac', 'Vac', 275], ['5000 Vrms', 'Vac', 5000], ['5kVrms', 'Vac', 5000],
    ['105°C', '°C', 105], ['105 ℃', '°C', 105], ['-40C', '°C', -40], ['−40°C', '°C', -40], ['+85°C', '°C', 85], ['0°C', '°C', 0], ['-0°C', '°C', 0],
    ['3950K', 'K', 3950], ['4ns', 's', 4e-9], ['4 µs', 's', 4e-6], ['2000h', 'h', 2000], ['2000 hours', 'h', 2000], ['40J', 'J', 40],
    ['10nC', 'C', 10e-9], ['2.54mm', 'mm', 2.54], ['100mil', 'mm', 2.54], ['0.1"', 'mm', 2.54], ['620nm', 'nm', 620],
    ['1.6N', 'N', 1.6], ['160gf', 'N', 1.569064], ['200mcd', 'cd', 0.2], ['85dB', 'dB', 85], ['120°', 'deg', 120], ['220mAh', 'Ah', 0.22],
    ['200%', 'ratio%', 200], ['30', 'number', 30],
  ] as [string, Unit, number][])('%s as %s is %d', (text, unit, expected) => {
    expect(Object.is(ok(text, unit), expected)).toBe(true);
  });

  it.each([
    ['105', '°C', /no unit/], ['105F', '°C', /not a temperature/], ['275V', 'Vac', /not an AC voltage/], ['-5mm', 'mm', /no sign/],
    ['4MS', 's', /not a time/], ['10%', 'number', /not a plain number/], ['3950', 'K', /no unit/], ['', 'mm', /empty/], ['1.2.3mm', 'mm', /not a length/],
  ] as [string, Unit, RegExp][])('refuses %j as %s', (text, unit, re) => {
    expect(refused(text, unit)).toMatch(re);
  });

  it('never reads an AC rating as a DC one', () => {
    expect(refused('275Vac', 'V')).toMatch(/not a voltage/);
  });
});

describe('parseRange: both ends, or a refusal', () => {
  it.each([
    ['-40°C..125°C', '°C', -40, 125], ['-40..125°C', '°C', -40, 125], ['-40 to 85 °C', '°C', -40, 85], ['-40~85℃', '°C', -40, 85], ['−55°C … +125°C', '°C', -55, 125],
    ['-40°C..-10°C', '°C', -40, -10], ['1.8V..3.6V', 'V', 1.8, 3.6], ['1.8...3.6V', 'V', 1.8, 3.6], ['1V8 to 3V3', 'V', 1.8, 3.3], ['5V..5V', 'V', 5, 5],
  ] as [string, Unit, number, number][])('%s is %d to %d', (text, unit, min, max) => {
    const r = parseRange(text, unit);
    expect(r.ok && r.value).toEqual({ min, max, unit });
  });

  it.each([
    ['..125°C', '°C', /open on one side/], ['-40°C..', '°C', /open on one side/], ['125°C', '°C', /not a range/], ['-40..125', '°C', /no unit/],
    ['125°C..-40°C', '°C', /runs backwards/], ['-40..25..85°C', '°C', /not one range/], ['-40V..125°C', '°C', /not a temperature/], ['1.8V..3.6A', 'V', /not a voltage/], ['', 'V', /not a range/],
  ] as [string, Unit, RegExp][])('refuses %j', (text, unit, re) => {
    const r = parseRange(text, unit);
    expect(!r.ok && r.reason).toMatch(re);
  });
});

describe('parseCount', () => {
  it.each([['4', 4], [' 40 ', 40]])('%j is %d', (t, n) => {
    const r = parseCount(t);
    expect(r.ok && r.value).toBe(n);
  });
  it.each(['0', '-1', '2.5', 'two', '', '1e3', '9999999'])('refuses %j', (t) => {
    expect(parseCount(t).ok).toBe(false);
  });
});
