import { describe, expect, it } from 'vitest';
import { canonicalManufacturer, sameManufacturer } from '../src/kicad/parts/manufacturers.js';

describe('manufacturer aliases (D14)', () => {
  it.each(['Renesas', 'Intersil', 'IDT', 'Integrated Device Technology', 'Dialog Semiconductor', 'Dialog', 'Dialog Semiconductor GmbH'])(
    '%s is Renesas',
    (name) => {
      expect(sameManufacturer(name, 'Renesas')).toBe(true);
      expect(canonicalManufacturer(name)).toBe('Renesas Electronics');
    },
  );

  it('keeps unrelated makers apart', () => {
    expect(sameManufacturer('Dialog', 'Texas Instruments')).toBe(false);
  });
});
