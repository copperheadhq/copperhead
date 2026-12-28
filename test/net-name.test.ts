import { describe, it, expect } from 'vitest';
import { unescapeNetName } from '../src/kicad/net-name.js';

/**
 * What KiCad 10.0.8 wrote as the net name for a global label stored as `stored`:
 * `kicad-cli sch export netlist --format kicadxml` on a schematic made for the probe, one label per row.
 * (The default s-expression netlist keeps the escapes as they are stored; the XML one shows the names.)
 */
const KICAD_NETLIST_NAME: [stored: string, netlist: string][] = [
  // the fourteen words KiCad turns back into a character
  ['A{slash}B', 'A/B'],
  ['A{dblquote}B', 'A"B'],
  ['A{quote}B', "A'B"],
  ['A{backslash}B', 'A\\B'],
  ['A{tab}B', 'A\tB'],
  ['A{return}B', 'AB'], // a line break is not part of a net name
  ['A{brace}B', 'A{B'],
  ['A{colon}B', 'A:B'],
  ['A{comma}B', 'A,B'],
  ['A{lt}B', 'A<B'],
  ['A{gt}B', 'A>B'],
  ['A{bar}B', 'A|B'],
  ['A{space}B', 'A B'],
  ['A{dollar}B', 'A$B'],
  // not escapes for KiCad: they stay as they are written
  ['A{semicolon}B', 'A{semicolon}B'],
  ['A{amp}B', 'A{amp}B'],
  ['A{foo}B', 'A{foo}B'],
  ['A{SLASH}B', 'A{SLASH}B'],
  ['~{RST}', '~{RST}'],
  ['IO_{2}', 'IO_{2}'],
  ['A{slash', 'A{slash'],
  ['PLAIN/SLASH', 'PLAIN/SLASH'],
  // where the escape sits, and more than one
  ['A{{slash}}B', 'A{/}B'],
  ['X{slash}{slash}Y', 'X//Y'],
  ['/LEAD{slash}MID', '/LEAD/MID'],
  ['{slash}', '/'],
  ['A{slash}', 'A/'],
  ['A{dblquote}', 'A"'],
  ['{brace}x{brace}', '{x{'],
];

describe('unescapeNetName (KiCad stores "/" in a net name as {slash})', () => {
  it.each(KICAD_NETLIST_NAME)('%j is the net %j', (stored, netlist) => {
    expect(unescapeNetName(stored)).toBe(netlist);
  });

  it('does not take a word of Object.prototype for an escape', () => {
    for (const name of ['{constructor}', '{toString}', '{hasOwnProperty}', '{__proto__}']) {
      expect(unescapeNetName(name)).toBe(name);
    }
  });

  it('returns a name with no escape as it is', () => {
    for (const name of ['GND', '+3V3', '-5V', 'KEY_DAH', '/Sheet1/NET', 'VDD1.8', '']) {
      expect(unescapeNetName(name)).toBe(name);
    }
  });
});
