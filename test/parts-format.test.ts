import { describe, it, expect } from 'vitest';
import { canonicalJson, canonicalSha256 } from '../src/kicad/parts/canonical.js';
import { formatManifest } from '../src/kicad/parts/format.js';
import { PART_IDENTITY } from '../src/kicad/parts/manufacturers.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { manifestRows } from '../src/kicad/parts/rows.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { buildExport, parseBom, SUPPLIERS, type BomRow } from '../src/kicad/bom-export.js';

// add-structured-part-specs, design D8 and D19: one text and one hash per
// content, and order lines derived from the entries.

const parse = (text: string) => {
  const { manifest, findings } = parseManifest(text);
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  return manifest;
};

describe('canonical JSON (RFC 8785)', () => {
  it('gives the RFC\'s own example', () => {
    const input = { numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 0.000000000000000000000000001], string: '\u20ac$\u000f\nA\'B"\\\\"/', literals: [null, true, false] };
    expect(canonicalJson(input)).toBe(String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`);
  });
  it('orders keys by UTF-16 code unit', () => {
    expect(Object.keys(JSON.parse(canonicalJson({ '€': 1, '\r': 1, 'דּ': 1, '1': 1, '😀': 1, '\u0080': 1, 'ö': 1 })))).toEqual(['1', '\r', '\u0080', 'ö', '€', '😀', 'דּ']);
  });
  it('is SHA-256 of those bytes', () => {
    expect(canonicalSha256({})).toBe('44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  });
});

const DOC = {
  version: 2,
  parts: [
    { verified: true, ref: 'R10', specs: { power: '0.1W', resistance: '10k', zz: '1' }, value: '10k', verification: { web: 1 }, odd: { b: 1, a: 2 } },
    { value: '1uF', ref: 'C1', mpn: 'X', category: 'capacitor' },
    { ref: 'R2', value: '1k' },
  ],
  $schema: './s.json',
};

describe('the manifest text every writer writes', () => {
  it('puts keys, specs and entries in one order, and loses nothing', () => {
    const text = formatManifest(JSON.stringify(DOC));
    const out = JSON.parse(text);
    expect(Object.keys(out)).toEqual(['$schema', 'version', 'parts']);
    expect(out.parts.map((p: { ref: string }) => p.ref)).toEqual(['C1', 'R2', 'R10']);
    expect(Object.keys(out.parts[2])).toEqual(['ref', 'value', 'specs', 'verified', 'verification', 'odd']);
    expect(Object.keys(out.parts[0])).toEqual(['ref', 'category', 'mpn', 'value']);
    expect(Object.keys(out.parts[2].specs)).toEqual(['resistance', 'power', 'zz']);
    expect(out).toEqual({ ...DOC, parts: [DOC.parts[1], DOC.parts[2], DOC.parts[0]] });
    expect(text.endsWith('}\n')).toBe(true);
  });
  it('orders specs by the stated category, or the one the refdes implies', () => {
    const keys = (p: object) => Object.keys(JSON.parse(formatManifest(JSON.stringify({ version: 2, parts: [p] }))).parts[0].specs);
    const specs = { tolerance: '20ppm', frequency: '16MHz', type: 'crystal' };
    expect(keys({ ref: 'X1', value: 'x', category: ' Crystal ', specs })).toEqual(['type', 'frequency', 'tolerance']);
    expect(keys({ ref: 'Y1', value: 'x', specs })).toEqual(['type', 'frequency', 'tolerance']);
    expect(keys({ ref: 'X1', value: 'x', specs })).toEqual(['tolerance', 'frequency', 'type']);
  });
  it('is stable: formatting twice changes nothing', () => {
    const once = formatManifest(JSON.stringify(DOC));
    expect(formatManifest(once)).toBe(once);
  });
  it.each(['{"version":1,"parts":[{"value":"1k","ref":"R2"},{"ref":"C1","value":"1"}]}', 'not json', '[]', '{"version":2,"parts":[{"value":"x"}]}', '{"version":2,"parts":"x"}'])('leaves anything else as it was: %s', (t) => {
    expect(formatManifest(t)).toBe(t);
  });
});

describe('the manifest hash', () => {
  const hash = (o: unknown, indent?: number) => parse(JSON.stringify(o, null, indent)).sha256;
  it('ignores key order and whitespace, and follows every value', () => {
    const reordered = { parts: DOC.parts.map((p) => Object.fromEntries(Object.entries(p).reverse())), $schema: DOC.$schema, version: 2 };
    expect(hash(reordered, 4)).toBe(hash(DOC));
    expect(hash({ ...DOC, parts: [...DOC.parts.slice(0, 2), { ref: 'R2', value: '1.0k' }] })).not.toBe(hash(DOC));
    expect(hash({ ...DOC, parts: [DOC.parts[1], DOC.parts[0], DOC.parts[2]] })).not.toBe(hash(DOC));
  });
  it('is in the version 2 render only', () => {
    expect(renderManifest(parse(JSON.stringify(DOC)))).toContain(`(sha256 ${hash(DOC)})`);
    const v1 = parse(JSON.stringify({ ...DOC, version: 1 }));
    expect(v1.sha256).toBeUndefined();
    expect(renderManifest(v1)).not.toContain('sha256');
  });
});

describe('order lines', () => {
  const opts = { boards: 1, spares: 0, includeUnverified: false };
  const row = (ref: string, mpn: string, extra: object = {}) => ({ ref, value: '10k', footprint: 'R:R_0603', manufacturer: 'TI', mpn, verified: true, ...extra });
  const build = (parts: object[], supplier: (typeof SUPPLIERS)[number], identity = PART_IDENTITY) => {
    const m = parse(JSON.stringify({ version: 2, parts }));
    return { m, rows: manifestRows(m), res: buildExport(manifestRows(m), supplier, { ...opts, identity }) };
  };

  it('counts fitted parts only (R7 not fitted beside R5 and R6)', () => {
    const parts = [row('R5', 'RC1', { footprint: 'L:X' }), row('R6', 'RC1', { footprint: 'L:X' }), row('R7', 'RC1', { footprint: 'L:X', dnp: true })];
    expect(build(parts, 'digikey').res.lines).toEqual([{ refdes: ['R5', 'R6'], mpn: 'RC1', manufacturer: 'TI', lcsc: '', quantity: 2 }]);
  });

  it('the render says which parts are not fitted, reads back the same, and has the column only then', () => {
    const parts = [row('R5', 'RC1'), row('R7', 'RC1', { dnp: true })];
    const { m, rows } = build(parts, 'digikey');
    const md = renderManifest(m);
    expect(md).toContain('| Alternates | DNP |');
    expect(parseBom(md)).toEqual(rows);
    expect(renderManifest(parse(JSON.stringify({ version: 2, parts: [row('R5', 'RC1'), row('R6', 'RC1', { dnp: false })] })))).not.toContain('DNP');
  });

  it('is a well-formed table with and without the DNP column, flags and substitutions included', () => {
    for (const dnp of [true, false]) {
      const parts = [row('R5', 'RC1', { dnp }), { ref: 'X1', value: 'x' }, { ref: 'C1', value: '1uF', suppliers: [{ supplier: 'lcsc', partNumber: 'C1' }] }, { ref: 'C2', value: '1uF', mpn: 'M', suppliers: [{ supplier: 'lcsc', partNumber: 'C77' }] }];
      const md = renderManifest(parse(JSON.stringify({ version: 2, parts, substitutions: [{ ref: 'R5', wanted: 'a', chosen: 'b', reason: 'c' }] })));
      const table = md.slice(0, md.indexOf('## Substitutions')).split('\n').filter((l) => l.startsWith('|'));
      expect(new Set(table.map((l) => l.split('|').length)), `dnp ${dnp}`).toEqual(new Set([dnp ? 14 : 13]));
      expect(md).not.toMatch(/null|undefined/);
      // the flag sits on the number the part is ordered by
      expect(md).toContain('| C1 (UNVERIFIED) |');
      expect(md).toContain('| M (UNVERIFIED) |');
      expect(md).toContain('| C77 |');
      expect(md).toContain('| R5 | a | b | c |');
    }
  });

  it('only a version 2 render can mark a part not fitted: a hand-written cell orders as it always has', () => {
    const md = '| Refdes | Value | Footprint | MPN | DNP |\n|---|---|---|---|---|\n| R1 | 10k | R:R_0603 | RC1 | (dnp) |\n';
    expect(parseBom(md)[0]).not.toHaveProperty('dnp');
    expect(parseBom(`<!-- rendered from parts.intent.json by copperhead draft_bom; edit the manifest, not this table -->\n\n${md}`)[0]).not.toHaveProperty('dnp');
  });

  it('a version 2 manifest joins MPNs that differ in spacing or width; BOM.md and version 1 keep them apart', () => {
    const parts = [row('R1', 'RC 1'), row('R2', 'rc1'), row('R3', 'ＲＣ1')];
    for (const s of SUPPLIERS) {
      expect(build(parts, s).res.lines.map((l) => l.refdes), s).toEqual([['R1', 'R2', 'R3']]);
      const rows: BomRow[] = build(parts, s).rows;
      expect(buildExport(rows, s, opts).lines.map((l) => l.refdes), s).toEqual([['R1'], ['R2'], ['R3']]);
    }
  });

  it('two spellings of one maker are no disagreement in version 2, and still one in BOM.md', () => {
    const parts = [row('R1', 'RC1'), row('R2', 'RC1', { manufacturer: 'Texas Instruments' })];
    const { res, rows } = build(parts, 'digikey');
    expect(res.warnings).toEqual([]);
    expect(buildExport(rows, 'digikey', opts).warnings).toEqual([expect.stringMatching(/different manufacturers/)]);
  });
});
