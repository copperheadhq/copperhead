import { describe, it, expect, afterEach } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSymbols } from '../src/kicad/sexp.js';
import { FootprintResolver } from '../src/kicad/footprints.js';
import { draftSchematicToText } from '../src/kicad/draft/draft.js';
import { footprintCase } from '../src/kicad/parts/agree.js';
import { parseManifest } from '../src/kicad/parts/manifest.js';
import { renderManifest } from '../src/kicad/parts/render.js';
import { checkDrift } from '../src/memory/drift.js';
import { runCheck } from '../src/commands/check.js';
import { syncVerify } from '../src/commands/sync.js';
import { flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs, design D18 (docs-memory delta, "Manifest agrees
// with the schematic"): a version 2 manifest is held to the symbols' fitted and
// in-BOM flags, their part-number fields, their pins and a stated case. The
// manifest is the source; the schematic is only read.

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FLAGS = path.join(FIXTURES, 'flags', 'flags.kicad_sch');

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface Sym {
  ref: string;
  value?: string;
  footprint?: string;
  flags?: string;
  fields?: Record<string, string>;
  /** A pin number, or `number:name`. */
  pins?: string[];
  unit?: number;
  libName?: string;
}

const R0603 = 'Resistor_SMD:R_0603_1608Metric';

/** A flat sheet with one library symbol per drawn symbol, so each can have its own pins. */
function sheet(symbols: Sym[]): string {
  const name = (i: number): string => symbols[i]!.libName ?? `T:S${i}`;
  const libs = symbols.map(
    (s, i) =>
      `(symbol "${name(i)}" (symbol "S${i}_1_1" ${(s.pins ?? ['1', '2']).map((p) => `(pin passive line (at 0 0 0) (length 1) (name "${p.split(':')[1] ?? '~'}") (number "${p.split(':')[0]}"))`).join(' ')}))`,
  );
  const drawn = symbols.map(
    (s, i) =>
      `(symbol ${s.libName ? `(lib_name "${s.libName}") ` : ''}(lib_id "T:S${i}") (at ${i * 20} 50 0) (unit ${s.unit ?? 1}) ${s.flags ?? '(in_bom yes) (on_board yes) (dnp no)'} (uuid "u${i}")` +
      ` (property "Reference" "${s.ref}") (property "Value" "${s.value ?? '10k'}") (property "Footprint" "${s.footprint ?? R0603}")` +
      `${Object.entries(s.fields ?? {}).map(([k, v]) => ` (property "${k}" "${v}")`).join('')})`,
  );
  return `(kicad_sch (version 20250114) (generator "test") (lib_symbols ${libs.join(' ')}) ${drawn.join('\n')})\n`;
}

const R = { ref: 'R1', value: '10k', package: '0603', manufacturer: 'Yageo', mpn: 'RC0603FR-0710KL', suppliers: [{ supplier: 'lcsc', partNumber: 'C98220' }] };

interface Repo {
  root: string;
  sch: string;
  drift: (notes?: string[]) => Promise<string[]>;
}

/** A repo whose BOM.md is the manifest's render, so only the schematic can disagree; `pads` gives footprints their pads. */
async function repo(parts: object[], symbols: Sym[], opts: { version?: number; pads?: Record<string, string[]> } = {}): Promise<Repo> {
  const root = await mkdtemp(path.join(tmpdir(), 'copperhead-agree-'));
  dirs.push(root);
  await mkdir(path.join(root, 'docs'));
  const text = flatJson({ version: opts.version ?? 2, parts });
  const { manifest, findings } = parseManifest(text);
  if (!manifest) throw new Error(findings.map((f) => f.detail).join('; '));
  await writeFile(path.join(root, 'docs', 'parts.intent.json'), text);
  await writeFile(path.join(root, 'docs', 'BOM.md'), renderManifest(manifest));
  const sch = path.join(root, 'b.kicad_sch');
  await writeFile(sch, sheet(symbols));
  await mkdir(path.join(root, '.copperhead'));
  await writeFile(path.join(root, '.copperhead', 'config.json'), JSON.stringify({ schematic: 'b.kicad_sch', docs: 'docs' }));
  const stock = path.join(root, 'footprints');
  await mkdir(stock);
  for (const [id, pads] of Object.entries(opts.pads ?? {})) {
    const [lib, name] = id.split(':') as [string, string];
    await mkdir(path.join(stock, `${lib}.pretty`), { recursive: true });
    await writeFile(path.join(stock, `${lib}.pretty`, `${name}.kicad_mod`), `(footprint "${name}" ${pads.map((p) => `(pad "${p}" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))`).join(' ')})`);
  }
  const drift = async (notes?: string[]): Promise<string[]> => {
    const footprints = await FootprintResolver.create({ projectDir: root, env: {}, stockDirs: [stock], global: null, kicadMajor: 10 });
    return (await checkDrift(root, 'docs', 'b.kicad_sch', { footprints, ...(notes ? { notes } : {}) })).map((m) => `${m.doc}: ${m.claim} | ${m.actual}`);
  };
  return { root, sch, drift };
}

describe('listSymbols: flags, fields and pins', () => {
  it('reads each flag from the symbol, and from every sheet above it as KiCad applies it', async () => {
    const got = Object.fromEntries((await listSymbols(FLAGS)).map((s) => [s.ref, [s.dnp, s.inBom, s.onBoard]]));
    expect(got).toEqual({
      R1: [false, true, true],
      R2: [true, true, true],
      R3: [false, false, true],
      R4: [false, true, false],
      R10: [true, true, true], // on a sheet marked dnp
      R11: [true, true, true], // on a sheet under that one
      R20: [false, false, false], // on a sheet out of the BOM and off the board
    });
  });

  it('returns the other properties as fields and the library symbol\'s pins', async () => {
    const r1 = (await listSymbols(FLAGS))[0]!;
    expect(r1).toMatchObject({ ref: 'R1', fields: { 'Manf#': 'RC0603FR-0710KL', 'LCSC Part #': 'C98220' }, pins: ['1', '2'] });
    expect(Object.keys(r1.fields)).not.toContain('Value');
  });

  it('reads a flag a file leaves out as KiCad does: fitted, in the BOM, on the board', async () => {
    const r = await repo([R], [{ ref: 'R1', flags: '' }]);
    expect((await listSymbols(r.sch))[0]).toMatchObject({ dnp: false, inBom: true, onBoard: true });
  });

  it('takes an edited library symbol\'s pins from its own cached copy', async () => {
    const r = await repo([R], [{ ref: 'R1', libName: 'S0_1', pins: ['7', '8', '8'] }]);
    expect((await listSymbols(r.sch))[0]!.pins).toEqual(['7', '8']);
  });
});

describe('fitted and in-BOM flags', () => {
  it('is clean when the manifest and the schematic agree', async () => {
    const r = await repo([R, { ...R, ref: 'R2', dnp: true }], [{ ref: 'R1' }, { ref: 'R2', flags: '(in_bom yes) (dnp yes)' }]);
    expect(await r.drift()).toEqual([]);
  });

  it('DNP disagrees: names the refdes and both values, either way round, and check fails', async () => {
    const r = await repo([{ ...R, ref: 'R7', dnp: true }, { ...R, ref: 'R8' }], [{ ref: 'R7' }, { ref: 'R8', flags: '(dnp yes)' }]);
    expect(await r.drift()).toEqual([
      expect.stringMatching(/^parts\.intent\.json: R7 is not fitted \(dnp\) \| R7 is fitted in the schematic/),
      expect.stringMatching(/^parts\.intent\.json: R8 is fitted \| R8 is not fitted \(dnp\) in the schematic/),
    ]);
    const before = await readFile(r.sch, 'utf8');
    const res = await runCheck(r.root, () => {});
    expect(res.drift.ok).toBe(false);
    expect(res.ok).toBe(false);
    expect(await readFile(r.sch, 'utf8')).toBe(before);
  });

  it('a part on a sheet marked not fitted disagrees with a manifest that fits it', async () => {
    const r = await repo(['R1', 'R2', 'R3', 'R4', 'R10', 'R11', 'R20'].map((ref) => ({ ...R, ref, ...(['R2', 'R11'].includes(ref) ? { dnp: true } : {}) })), [{ ref: 'R1' }]);
    await cp(path.dirname(FLAGS), r.root, { recursive: true });
    await cp(path.join(r.root, 'flags.kicad_sch'), r.sch);
    expect(await r.drift()).toEqual([
      expect.stringMatching(/R3 is excluded from the BOM/),
      expect.stringMatching(/R10 is fitted \| R10 is not fitted/),
      expect.stringMatching(/R20 is excluded from the BOM/),
    ]);
  });

  it('a part to order that KiCad leaves out of the BOM is drift; a part not bought, or not fitted, is not', async () => {
    const out = '(in_bom no) (dnp no)';
    const r = await repo(
      [R, { ref: 'H1', value: 'Hole', footprint: R0603, noPart: true }, { ...R, ref: 'R3', dnp: true }],
      [{ ref: 'R1', flags: out }, { ref: 'H1', value: 'Hole', flags: out }, { ref: 'R3', flags: '(in_bom no) (dnp yes)' }],
    );
    const d = await r.drift();
    expect(d).toHaveLength(1);
    expect(d[0]).toMatch(/^parts\.intent\.json: R1 is a part to order \| R1 is excluded from the BOM in the schematic \(in_bom no\)/);
  });

  it('compares every unit of a multi-unit part, and says one difference once', async () => {
    const one = await repo([R], [{ ref: 'R1' }, { ref: 'R1', unit: 2, flags: '(dnp yes)', fields: { MPN: 'OTHER' } }]);
    expect(await one.drift()).toEqual([expect.stringMatching(/R1 is not fitted/), expect.stringMatching(/MPN OTHER/)]);
    const both = await repo([R], [{ ref: 'R1', flags: '(dnp yes)' }, { ref: 'R1', unit: 2, flags: '(dnp yes)' }]);
    expect(await both.drift()).toHaveLength(1);
  });

  it('compares an off-board part that is drawn, and passes one that is not', async () => {
    const bt = { ref: 'BT1', value: 'LiPo', mpn: 'LP503035', manufacturer: 'PKCell', offBoard: true };
    expect(await (await repo([bt, R], [{ ref: 'R1' }])).drift()).toEqual([]);
    const d = await (await repo([bt], [{ ref: 'BT1', value: 'LiPo', flags: '(on_board no)', fields: { MPN: 'LP999999' } }])).drift();
    expect(d).toEqual([expect.stringMatching(/BT1 MPN LP503035 \| BT1 MPN LP999999 on the symbol/)]);
  });
});

describe('part-number fields on the symbol', () => {
  it('a stale MPN is reported with both values and which side to edit, and nothing is rewritten', async () => {
    const r = await repo([{ ref: 'U1', value: 'MCU', footprint: R0603, libId: 'T:S0', mpn: 'STM32F103CBT6', manufacturer: 'STMicroelectronics' }], [{ ref: 'U1', value: 'MCU', fields: { MPN: 'STM32F103C8T6' } }]);
    const manifest = path.join(r.root, 'docs', 'parts.intent.json');
    const before = [await readFile(r.sch, 'utf8'), await readFile(manifest, 'utf8')];
    expect(await r.drift()).toEqual([
      'parts.intent.json: U1 MPN STM32F103CBT6 | U1 MPN STM32F103C8T6 on the symbol (the manifest is the source; edit the symbol, or parts.intent.json if the symbol is right)',
    ]);
    expect([await readFile(r.sch, 'utf8'), await readFile(manifest, 'utf8')]).toEqual(before);
  });

  it.each([
    ['MPN', 'mpn'], ['MPN', 'Manf#'], ['MPN', 'MANF #'],
    ['manufacturer', 'Manufacturer'], ['manufacturer', 'MFR'],
    ['LCSC', 'lcsc'], ['LCSC', 'LCSC Part #'], ['LCSC', 'JLCPCB Part #'],
  ])('compares the %s with a field named %s', async (label, field) => {
    const r = await repo([R], [{ ref: 'R1', fields: { [field]: 'C1' } }]);
    expect(await r.drift()).toEqual([expect.stringMatching(new RegExp(`R1 ${label} \\S+ \\| R1 ${label} C1 on the symbol`))]);
  });

  it('accepts the same part written another way, an absent field, a placeholder and an unrelated field', async () => {
    const r = await repo(
      [R, { ...R, ref: 'R2' }, { ...R, ref: 'R3' }],
      [
        { ref: 'R1', fields: { MPN: ' rc0603fr-0710kl (UNVERIFIED)', Manufacturer: 'YAGEO Corp', LCSC: 'c98220' } },
        { ref: 'R2' },
        { ref: 'R3', fields: { MPN: 'TBD', Manufacturer: '', LCSC: '-', 'Mfr. Notes': 'x', Datasheet: '~' } },
      ],
    );
    expect(await r.drift()).toEqual([]);
  });

  it("reads KiCad's empty-field sentinel ~ as an absent field, never as a value", async () => {
    const r = await repo(
      [R, { ...R, ref: 'R2' }],
      [
        { ref: 'R1', fields: { MPN: '~', Manufacturer: '~', LCSC: '~' } },
        { ref: 'R2', fields: { MPN: ' ~ ', 'Manf#': '~', Mfr: '~', 'LCSC Part #': '~' } },
      ],
    );
    expect(await r.drift()).toEqual([]);
  });

  it('reads every alias: the second field can be the stale one', async () => {
    const r = await repo([R], [{ ref: 'R1', fields: { MPN: R.mpn, 'Manf#': 'OLD-1' } }]);
    expect(await r.drift()).toEqual([expect.stringMatching(/MPN OLD-1/)]);
  });

  it('says nothing when the manifest has no value to compare', async () => {
    const bare = { ref: 'R1', value: '10k', package: '0603' };
    const r = await repo([bare, { ref: 'H1', value: 'Hole', footprint: R0603, noPart: true }], [{ ref: 'R1', fields: { MPN: 'X', Manufacturer: 'Y', LCSC: 'C1' } }, { ref: 'H1', value: 'Hole', fields: { MPN: 'X' } }]);
    expect(await r.drift()).toEqual([]);
  });
});

describe('pins against pads', () => {
  const DFN = 'Package_DFN_QFN:DFN-8-1EP_3x3mm_P0.5mm_EP1.66x2.38mm';
  const SOT = 'Package_TO_SOT_SMD:SOT-23';
  const part = (footprint: string): object => ({ ref: 'U2', value: 'X', footprint, libId: 'T:S0', mpn: 'M1', manufacturer: 'Acme' });
  const eight = ['1', '2', '3', '4', '5', '6', '7', '8'];

  it('an exposed pad is not drift', async () => {
    const notes: string[] = [];
    const r = await repo([part(DFN)], [{ ref: 'U2', value: 'X', footprint: DFN, pins: eight }], { pads: { [DFN]: [...eight, '9'] } });
    expect(await r.drift(notes)).toEqual([]);
    expect(notes).toEqual([]);
  });

  it('a pin with no pad is drift, pins matched by number and not by count', async () => {
    const r = await repo([part(SOT)], [{ ref: 'U2', value: 'X', footprint: SOT, pins: ['B', 'C', 'E'] }], { pads: { [SOT]: ['1', '2', '3'] } });
    expect(await r.drift()).toEqual([expect.stringMatching(/^parts\.intent\.json: U2 footprint Package_TO_SOT_SMD:SOT-23 fits its symbol \| .*change the symbol or the footprint, and parts\.intent\.json with it/)]);
  });

  it('a pad the library itself leaves unconnected is a note, not drift', async () => {
    const notes: string[] = [];
    const r = await repo([part(SOT)], [{ ref: 'U2', value: 'X', footprint: SOT, pins: ['1', '2'] }], { pads: { [SOT]: ['1', '2', '3'] } });
    expect(await r.drift(notes)).toEqual([]);
    expect(notes).toEqual([expect.stringMatching(/U2.*unconnected by design/)]);
    expect(await r.drift()).toEqual([]);
  });

  it('takes the pins of all units together', async () => {
    const r = await repo([part(SOT)], [{ ref: 'U2', value: 'X', footprint: SOT, pins: ['1', '2'] }, { ref: 'U2', value: 'X', footprint: SOT, unit: 2, pins: ['3', '4'] }], { pads: { [SOT]: ['1', '2', '3'] } });
    expect(await r.drift()).toEqual([expect.stringMatching(/fits its symbol \| .*4/)]);
  });

  it('a symbol with no pins, and a footprint that is not installed, say nothing', async () => {
    const notes: string[] = [];
    expect(await (await repo([part(SOT)], [{ ref: 'U2', value: 'X', footprint: SOT, pins: [] }], { pads: { [SOT]: ['1'] } })).drift(notes)).toEqual([]);
    expect(notes).toEqual([]);
    expect(await (await repo([part(SOT)], [{ ref: 'U2', value: 'X', footprint: SOT, pins: ['B'] }])).drift()).toEqual([]);
  });
});

describe('a stated case against the footprint', () => {
  const T = (size: string): string => `Capacitor_Tantalum_SMD:CP_EIA-${size}`;
  const cap = (footprint: string, kase: string): Promise<Repo> =>
    repo([{ ref: 'C3', value: '10uF', category: 'capacitor', footprint, libId: 'T:S0', mpn: 'T1', manufacturer: 'KEMET', specs: { technology: 'tantalum', case: kase } }], [{ ref: 'C3', value: '10uF', footprint }]);

  it('a tantalum of another size is drift naming both', async () => {
    const d = await (await cap(T('6032-28_Kemet-C'), '3528-21')).drift();
    expect(d).toEqual([expect.stringMatching(/C3 case 3528-21 \| C3 case 6032 from its footprint Capacitor_Tantalum_SMD:CP_EIA-6032-28_Kemet-C/)]);
  });

  it('a lower tantalum on the taller footprint of its size is not drift', async () => {
    expect(await (await cap(T('3528-21_Kemet-B'), '3528-12')).drift()).toEqual([]);
  });

  it('a bare code is imperial, so 0603 does not fit the metric-0603 footprint', async () => {
    const mlcc = (footprint: string, kase: string): Promise<string[]> =>
      repo([{ ref: 'C1', value: '1uF', category: 'capacitor', footprint, libId: 'T:S0', mpn: 'M', manufacturer: 'Murata', specs: { technology: 'mlcc', case: kase } }], [{ ref: 'C1', value: '1uF', footprint }]).then((r) => r.drift());
    expect(await mlcc('Capacitor_SMD:C_0603_1608Metric', '0603')).toEqual([]);
    expect(await mlcc('Capacitor_SMD:C_0201_0603Metric', '0603')).toEqual([expect.stringMatching(/case 0603 \| C1 case 0201 \(0603 metric\)/)]);
    expect(await mlcc('Capacitor_SMD:C_1411_3528Metric', '3528-21')).toEqual([]);
    expect(await mlcc('Capacitor_THT:C_Disc_D3.0mm', '0603')).toEqual([]);
  });

  it('reads the case a footprint name states, and none from a name that states none', () => {
    expect(footprintCase('Capacitor_SMD:C_0603_1608Metric_Pad1.08x0.95mm_HandSolder')).toEqual({ imperial: '0603', metric: '1608' });
    expect(footprintCase('Resistor_SMD:R_01005_0402Metric')).toEqual({ imperial: '01005', metric: '0402' });
    expect(footprintCase('Capacitor_Tantalum_SMD:CP_EIA-7343-31_Kemet-D')).toEqual({ metric: '7343' });
    expect(footprintCase('Package_SO:SOIC-8_3.9x4.9mm_P1.27mm')).toBeNull();
  });
});

describe('where the comparison applies', () => {
  const stale: Sym[] = [{ ref: 'R1', flags: '(in_bom no) (dnp yes)', fields: { MPN: 'OTHER' }, pins: ['A'] }];

  it('a version 1 manifest, and a BOM.md with none, are checked as before', async () => {
    const pads = { [R0603]: ['1', '2'] };
    const v1 = await repo([{ ref: 'R1', value: '10k', package: '0603', mpn: 'RC0603FR-0710KL' }], stale, { version: 1, pads });
    expect(await v1.drift()).toEqual([]);
    await rm(path.join(v1.root, 'docs', 'parts.intent.json'));
    expect(await v1.drift()).toEqual([]);
    expect((await (await repo([R], stale, { pads })).drift()).length).toBeGreaterThan(1);
  });

  it('a symbol KiCad leaves out of the BOM needs no version 2 entry; version 1 is unchanged', async () => {
    const drawn: Sym[] = [{ ref: 'R1' }, { ref: 'TP1', flags: '(in_bom no)' }];
    expect(await (await repo([R], drawn)).drift()).toEqual([]);
    expect(await (await repo([R], [{ ref: 'R1' }, { ref: 'TP1' }])).drift()).toEqual([expect.stringMatching(/TP1 absent/)]);
    expect(await (await repo([{ ref: 'R1', value: '10k', package: '0603', mpn: 'M' }], drawn, { version: 1 })).drift()).toEqual([expect.stringMatching(/TP1 absent/)]);
  });

  it('a refdes missing from the schematic is reported once, by the BOM.md comparison', async () => {
    const r = await repo([R, { ...R, ref: 'R2' }], [{ ref: 'R1' }]);
    expect(await r.drift()).toEqual(['BOM.md: R2 exists | R2 not in schematic']);
  });

  it('sync never proposes rewriting the manifest to match a stale symbol', async () => {
    const r = await repo([R], [{ ref: 'R1', value: '22k', fields: { MPN: 'OTHER' } }]);
    const items = (await syncVerify(r.root)).resolvable.filter((i) => i.kind === 'drift');
    expect(items.map((i) => [i.doc, i.resolution])).toEqual([
      ['BOM.md', expect.stringMatching(/update BOM\.md to match the as-built schematic/)],
      ['parts.intent.json', expect.stringMatching(/the source for which part is ordered: correct the symbol/)],
    ]);
  });

  it('a pin map that the drawn symbol contradicts is drift; one it cannot be checked against is a note', async () => {
    const q = { ref: 'Q1', value: 'X', footprint: 'T:SOT', libId: 'T:S0', category: 'transistor', mpn: 'M1', specs: { pinMap: '1=G, 2=S, 3=D' } };
    const at = async (pins: string[], notes?: string[]) => (await repo([q], [{ ref: 'Q1', value: 'X', footprint: 'T:SOT', pins }], { pads: { 'T:SOT': ['1', '2', '3'] } })).drift(notes);
    expect(await at(['1:G', '2:S', '3:D'])).toEqual([]);
    expect(await at(['1:G', '2:D', '3:S'])).toEqual([expect.stringMatching(/Q1 pinMap .*pin 2 is S, not D, pin 3 is D, not S; check the datasheet/)]);
    const notes: string[] = [];
    expect(await at(['1', '2', '3'], notes)).toEqual([]);
    expect(notes).toEqual([expect.stringMatching(/^Q1: pinMap not checked/)]);
  });

  it('a footprint library that is not installed is one note naming it and its parts, never a silent pass', async () => {
    const refs = ['R1', 'R2', 'R3', 'R4', 'R5'];
    const notes: string[] = [];
    expect(await (await repo(refs.map((ref) => ({ ...R, ref })), refs.map((ref) => ({ ref })))).drift(notes)).toEqual([]);
    expect(notes).toEqual(['pads not checked: footprints from library Resistor_SMD not installed here (R1, R2, R3 and 2 more)']);
  });

  it('check prints a note, and carries it in its result only when there is one', async () => {
    const lib = 'Local:PAD3';
    const part = { ref: 'U2', value: 'X', footprint: lib, libId: 'T:S0', mpn: 'M1', manufacturer: 'Acme' };
    const withPads = async (pads: string[]) => {
      const made = await repo([part], [{ ref: 'U2', value: 'X', footprint: lib, pins: ['1', '2'] }], { pads: { [lib]: pads } });
      await writeFile(path.join(made.root, 'fp-lib-table'), '(fp_lib_table (version 7) (lib (name "Local")(type "KiCad")(uri "${KIPRJMOD}/footprints/Local.pretty")(options "")(descr "")))\n');
      return made;
    };
    const r = await withPads(['1', '2', '3']);
    const log: string[] = [];
    const res = await runCheck(r.root, (s) => log.push(s));
    expect(res.drift).toMatchObject({ ok: true, notes: [expect.stringMatching(/U2/)] });
    expect(log.some((l) => l.startsWith('drift note: ') && l.includes('U2'))).toBe(true);
    const quiet = await runCheck((await withPads(['1', '2'])).root, () => {});
    expect(quiet.drift).not.toHaveProperty('notes');
  });
});

describe('a drafted schematic agrees with the manifest it was drafted from', () => {
  async function draft(dnp: boolean, version: number): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'copperhead-agree-draft-'));
    dirs.push(root);
    await cp(path.join(FIXTURES, 'draft', 'docs'), path.join(root, 'docs'), { recursive: true });
    await cp(path.join(FIXTURES, 'draft', 'schematic.intent.json'), path.join(root, 'b.intent.json'));
    const parts = [
      { ref: 'J1', value: 'Conn_01x03', libId: 'CopperConn:Conn_01x03', footprint: 'Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical', mpn: 'PH-3', group: 'Power' },
      { ref: 'U1', value: 'MCU8', libId: 'CopperMCU:MCU8', footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm', mpn: 'MCU8-SOIC', group: 'MCU' },
      { ref: 'R1', value: '10k', package: '0603', group: 'MCU' },
      { ref: 'R2', value: '10k', package: '0603', group: 'MCU', ...(dnp ? { dnp: true } : {}) },
      { ref: 'C1', value: '100n', package: '0402', group: 'MCU' },
    ];
    const text = flatJson({ version, parts });
    await writeFile(path.join(root, 'docs', 'parts.intent.json'), text);
    await writeFile(path.join(root, 'docs', 'BOM.md'), renderManifest(parseManifest(text).manifest!));
    const res = await draftSchematicToText({ repoRoot: root, intentPath: 'b.intent.json', schematic: 'b.kicad_sch', docsDir: 'docs', symbolDirs: [path.join(FIXTURES, 'symlib')] });
    if (!res.ok) throw new Error(res.message);
    await writeFile(path.join(root, 'b.kicad_sch'), res.text!);
    expect((await checkDrift(root, 'docs', 'b.kicad_sch')).filter((m) => m.doc !== 'PINOUT.md')).toEqual([]);
    return res.text!;
  }

  it('draws a part marked dnp as not fitted, and changes nothing else', async () => {
    const plain = await draft(false, 2);
    const marked = await draft(true, 2);
    expect(plain).not.toContain('(dnp yes)');
    expect(marked.match(/\(dnp yes\)/g)).toHaveLength(1);
    expect(marked.replace('(dnp yes)', '(dnp no)')).toBe(plain);
    expect(await draft(false, 1)).toBe(plain);
  });
});
