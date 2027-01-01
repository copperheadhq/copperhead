import { describe, it, expect, vi } from 'vitest';
import { checkPartData } from '../src/kicad/parts/data.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { hasDigitComma, isBValueToken, ratingsInValue, specsFromDesign } from '../src/kicad/parts/categories.js';
import { importBom } from '../src/kicad/parts/import.js';
import { blockPipeWrites } from '../src/util/pipes.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs: what the pre-merge review of #641 found.

type Obj = Record<string, unknown>;

const bom = (...rows: string[]): string =>
  ['| Refdes | Value | Footprint | MPN | Manufacturer |', '| --- | --- | --- | --- | --- |', ...rows].join('\n') + '\n';

const imported = (md: string) => {
  const r = importBom(md);
  const json = r.json ? (JSON.parse(r.json) as { components: Record<string, Obj> }) : null;
  return { ...r, components: json?.components ?? {} };
};

describe('a decimal comma in a Value cell fills no spec on import', () => {
  it('does not record 6,3V as 3V', () => {
    const r = imported(bom('| C1 | 4,7uF 6,3V | Capacitor_SMD:C_0603_1608Metric | GRM188R60J475KE19D | Murata |'));
    const specs = (r.components['GRM188R60J475KE19D']?.specs ?? {}) as Obj;
    expect(specs.voltage).toBeUndefined();
    expect(r.notes).toContainEqual(expect.stringContaining('C1: value "4,7uF 6,3V" has a comma between digits, so no spec was read from it'));
    expect(r.notes.some((n) => /"6" in value|"4" in value/.test(n))).toBe(false);
  });
  it('still reads a Value with a decimal point', () => {
    const r = imported(bom('| C1 | 4.7uF 6.3V | Capacitor_SMD:C_0603_1608Metric | GRM188R60J475KE19D | Murata |'));
    expect((r.components['GRM188R60J475KE19D']?.specs as Obj).voltage).toBe('6.3V');
  });
});

describe('a comma beside a chip size only separates', () => {
  it.each([
    ['capacitor', '0402,100nF', 1e-7],
    ['capacitor', '100nF,0402', 1e-7],
    ['resistor', '0603,10k', 10000],
    ['resistor', '0R01,2512', 0.01],
    ['resistor', '10k,0603,1%', 10000],
  ] as const)('reads the %s "%s"', (category, value, rating) => {
    expect(hasDigitComma(value)).toBe(false);
    expect(ratingsInValue(category, value)).toEqual([rating]);
  });
  it.each(['4,7k', '0,1uF', '1,000uF', '4,7uF 6,3V', '0402,4,7uF', '4,7uF,0402'])('still cannot read "%s"', (value) => {
    expect(hasDigitComma(value)).toBe(true);
    expect(ratingsInValue('capacitor', value)).toEqual([]);
    expect(ratingsInValue('resistor', value)).toEqual([]);
  });
  it('imports and checks the row with no comma note or error', () => {
    const r = imported(bom('| C1 | 0402,100nF | Capacitor_SMD:C_0402_1005Metric | GRM155R71C104KA88D | Murata |'));
    expect(r.errors).toEqual([]);
    expect(r.notes.filter((n) => /comma/.test(n))).toEqual([]);
    expect(checkPartData(r.manifest!).errors).toEqual([]);
    const bad = imported(bom('| C1 | 0,1uF | Capacitor_SMD:C_0402_1005Metric | GRM155R71C104KA88D | Murata |'));
    expect(checkPartData(bad.manifest!).errors.map((e) => e.detail)).toContainEqual(expect.stringContaining('has a comma between digits'));
  });
});

describe("a thermistor's B-value is never read as its resistance", () => {
  it('names a B-value token only on a thermistor', () => {
    expect(isBValueToken('thermistor', '3950K')).toBe(true);
    expect(isBValueToken('thermistor', '3435.5K')).toBe(true);
    expect(isBValueToken('thermistor', '10k')).toBe(false);
    expect(isBValueToken('thermistor', '100K')).toBe(false);
    expect(isBValueToken('resistor', '3950K')).toBe(false);
  });
  it('derives no resistance from "NTC 3950K", and the 10k from "10k 3950K"', () => {
    expect(ratingsInValue('thermistor', 'NTC 3950K')).toEqual([]);
    expect(ratingsInValue('thermistor', '3950K')).toEqual([]);
    expect(specsFromDesign('thermistor', 'NTC 3950K', null)).toEqual({});
    expect(specsFromDesign('thermistor', '10k 3950K', null).resistance?.value).toBe(10000);
    // whatever joins the two
    for (const v of ['10K/3950K', '3950K/10K', '10K,3950K', '10K;3950K']) expect(ratingsInValue('thermistor', v)).toEqual([10000]);
    expect(specsFromDesign('thermistor', '10K/3950K', null).resistance?.value).toBe(10000);
    // a resistor's 3950K is still 3.95 MΩ
    expect(ratingsInValue('resistor', '3950K')).toEqual([3950000]);
  });
  it('lets a thermistor whose Value states its B-value pass with a correct resistance', () => {
    const m = parseManifest(
      flatJson({
        version: 2,
        parts: [
          {
            ref: 'TH1',
            value: 'NTC 3950K',
            category: 'thermistor',
            manufacturer: 'Murata',
            mpn: 'NCP18XH103F03RB',
            specs: { type: 'ntc', resistance: '10k', tolerance: '±1%', bValue: '3380K @ 25/50' },
            alternates: [{ manufacturer: 'TDK', mpn: 'NTCG163JF103FT1', specs: { resistance: '10k' } }],
          },
        ],
      }),
    ).manifest!;
    const errors = checkPartData(m).errors.map((e) => e.detail);
    expect(errors.filter((e) => /resistance|3950K|3\.95/.test(e))).toEqual([]);
  });
  it('does not import a B-value as the resistance', () => {
    const r = imported(bom('| TH1 | 10k 3950K | Resistor_SMD:R_0603_1608Metric | NCP18XH103F03RB | Murata |'));
    expect(r.notes).toContainEqual(expect.stringContaining('TH1: "3950K" in value "10k 3950K" is bValue without its condition'));
    expect(r.notes.some((n) => /could be resistance/.test(n))).toBe(false);
  });
  it.each(['10K 3950', 'NTC 10K B3950', '10K 3950K'])('does not ask whether the 10K of "%s" is a B-value', (value) => {
    const r = imported(bom(`| TH1 | ${value} | Resistor_SMD:R_0603_1608Metric | NCP18XH103F03RB | Murata |`));
    expect(r.errors).toEqual([]);
    expect(r.notes.filter((n) => /could be resistance or bValue/.test(n))).toEqual([]);
    expect((r.components['NCP18XH103F03RB']?.specs as Obj | undefined)?.bValue).toBeUndefined();
  });
});

describe('refs that differ only in case', () => {
  const entry = (ref: string): Obj => ({ ref, value: '10k', category: 'resistor', manufacturer: 'Yageo', mpn: 'RC0603FR-0710KL' });
  it('are one refdes in a version 2 manifest', () => {
    const { findings } = parseManifest(flatJson({ version: 2, parts: [entry('R1'), entry('r1')] }));
    expect(findings.map((f) => f.detail)).toContain('duplicate refdes r1 (also written R1; refs differ only in case)');
  });
  it('keep their exact comparison in a version 1 manifest, whose exports must not change', () => {
    const v1 = (ref: string): Obj => ({ ref, value: '10k', mpn: 'RC0603FR-0710KL' });
    const { findings } = parseManifest(JSON.stringify({ version: 1, parts: [v1('R1'), v1('r1')] }));
    expect(findings.filter((f) => /duplicate/.test(f.detail))).toEqual([]);
  });
  it('an exact duplicate keeps its message', () => {
    const { findings } = parseManifest(flatJson({ version: 2, parts: [entry('R1'), entry('R1')] }));
    expect(findings.map((f) => f.detail)).toContain('duplicate refdes R1');
  });
});

describe('pipe writes block for every command but the MCP server', () => {
  const stream = () => ({ _handle: { setBlocking: vi.fn() } });
  it('block for an ordinary command', () => {
    const [out, err] = [stream(), stream()];
    expect(blockPipeWrites('check', [out, err])).toBe(true);
    expect(out._handle.setBlocking).toHaveBeenCalledWith(true);
    expect(err._handle.setBlocking).toHaveBeenCalledWith(true);
  });
  it('keep Node\'s default for `mcp`, so a host that stops reading its log cannot freeze it', () => {
    const [out, err] = [stream(), stream()];
    expect(blockPipeWrites('mcp', [out, err])).toBe(false);
    expect(out._handle.setBlocking).not.toHaveBeenCalled();
    expect(err._handle.setBlocking).not.toHaveBeenCalled();
  });
  it('ignore a stream with no pipe handle (a file or a terminal)', () => {
    expect(() => blockPipeWrites('check', [{}, { _handle: null }])).not.toThrow();
  });
});
