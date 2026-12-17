import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execa } from 'execa';
import { CATEGORIES, REGISTRY, enumValues, fieldsOf, whenOf, type FieldSpec, type PartCategory } from '../src/kicad/parts/categories.js';
import { checkPartData } from '../src/kicad/parts/data.js';
import { COMPONENT_KEYS, ENTRY_KEY_ORDER, MANIFEST_KEY_ORDER, parseManifest } from '../src/kicad/parts/manifest.js';
import { SCHEMA_FILE, fieldReference, manifestSchema, manifestSchemaText } from '../src/kicad/parts/schema.js';
import { catalog } from '../src/capabilities/index.js';
import { STAGES } from '../src/commands/create.js';
import { flat, flatJson } from './helpers/flat-manifest.js';

// add-structured-part-specs, design D17: the JSON Schema, the docs tables and
// the agent's field list all come from the registry, and the schema never
// refuses what the validator accepts.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// the validator the MCP SDK installs; the product never loads it
interface Validator { (data: unknown): boolean; errors?: { instancePath: string; message?: string }[] | null }
const Ajv = (createRequire(import.meta.url)('ajv/dist/2020.js') as { default: new (o: object) => { compile: (s: object) => Validator } }).default;
const valid = new Ajv({ strict: true, strictTypes: false, strictRequired: false, allErrors: true }).compile(manifestSchema());

type Entry = Record<string, unknown>;
const errorsOf = (m: unknown): string[] => {
  const { manifest, findings } = parseManifest(flatJson(m));
  return manifest ? checkPartData(manifest).errors.map((e) => e.detail) : findings.map((f) => f.detail);
};
const v2 = (...parts: Entry[]): object => ({ version: 2, parts });
/** The validator accepts it, and so does the schema. */
function accepts(m: object): void {
  expect(errorsOf(m)).toEqual([]);
  valid(flat(m));
  expect(valid.errors ?? []).toEqual([]);
}
/** Both refuse it. */
function refuses(m: object): void {
  expect(errorsOf(m).length).toBeGreaterThan(0);
  expect(valid(flat(m))).toBe(false);
}

const R1 = { ref: 'R1', value: '10k', package: '0603' };

/** One entry per category and kind, stating every field that kind can, by its own example. */
function everyKind(): { name: string; entry: Entry }[] {
  return CATEGORIES.flatMap((category: PartCategory) => {
    const spec = REGISTRY[category];
    const disc = spec.discriminator ? fieldsOf(category).find((x) => x.name === spec.discriminator)! : null;
    const kinds = disc && disc.type.kind === 'enum' ? enumValues(disc.type) : [undefined];
    return kinds.map((kind) => {
      const when = whenOf(category, kind);
      const example = (x: FieldSpec): string => when?.restrict?.[x.name]?.[0] ?? when?.shape?.[x.name]?.example ?? x.example;
      const specs = Object.fromEntries(fieldsOf(category).map((x) => [x.name, x.name === disc?.name ? kind! : example(x)]));
      const value = spec.primary ? specs[spec.primary]! : 'X';
      return { name: `${category} ${kind ?? ''}`.trim(), entry: { ref: `${spec.infer[0] ?? 'U'}1`, category, value, specs, alternates: [{ manufacturer: 'Other', mpn: 'ALT', specs }] } };
    });
  });
}

describe('the generated files are the registry\'s', () => {
  it('the committed schema equals the generated one (run `npm run gen:parts`)', async () => {
    expect((await readFile(path.join(ROOT, SCHEMA_FILE), 'utf8')).replace(/\r\n/g, '\n')).toBe(manifestSchemaText());
  });

  it('the docs page holds the generated field tables (run `npm run gen:parts`)', async () => {
    const md = (await readFile(path.join(ROOT, 'docs/src/content/docs/reference/parts-manifest.md'), 'utf8')).replace(/\r\n/g, '\n');
    expect(md.split('<!-- generated: fields -->')[1]!.split('<!-- /generated -->')[0]!.trim()).toBe(fieldReference());
  });

  it('the docs page\'s example is a valid manifest', async () => {
    const md = await readFile(path.join(ROOT, 'docs/src/content/docs/reference/parts-manifest.md'), 'utf8');
    const example = JSON.parse(/```json\r?\n([\s\S]*?)```/.exec(md)![1]!) as object;
    accepts(example);
    expect(checkPartData(parseManifest(flatJson(example)).manifest!).gaps).toEqual([]);
  });

  it('the package ships the schema, and `parts schema` prints it outside any project', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as { files: string[] };
    expect(pkg.files).toContain('schemas');
    const { stdout } = await execa('npx', ['tsx', path.join(ROOT, 'src/cli.ts'), 'parts', 'schema'], { cwd: ROOT });
    expect(`${stdout}\n`).toBe(manifestSchemaText());
  });

  it('names every key the parser knows', () => {
    const s = manifestSchema() as { properties: object; $defs: { part: { properties: object }; component: { properties: object } } };
    expect(Object.keys(s.properties).sort()).toEqual([...MANIFEST_KEY_ORDER].sort());
    expect(Object.keys(s.$defs.part.properties).sort()).toEqual([...ENTRY_KEY_ORDER].sort());
    expect(Object.keys(s.$defs.component.properties).sort()).toEqual([...COMPONENT_KEYS].sort());
  });
});

describe('the schema accepts what the validator accepts', () => {
  it.each(everyKind())('$name, with every field it can state', ({ entry }) => {
    accepts(v2(entry));
  });

  it('the spellings the parser folds: case, spaces, blanks and aliases', () => {
    accepts(v2({
      ...R1, ref: ' R1 ', category: ' Resistor ', mpn: '', msl: '2A', qualifications: ['aec q200 g1'],
      suppliers: [{ supplier: 'LCSC', partNumber: 'c25804', packaging: 'Cut_Tape' }], lifecycle: { status: 'Active', asOf: '2026-12-01', source: 'maker' },
      specs: { type: 'Chip', composition: 'Thick Film' },
    }));
    accepts(v2({ ...R1, category: ' ', msl: '', specs: { resistance: '10k' } }));
    accepts(v2({ ref: 'C1', value: '1nF', specs: { dielectric: 'NP0' } }));
    accepts(v2({ ref: 'r12a', value: '10k', specs: { power: '1/4W' } }));
  });

  it('every other key: flags, requirements, substitutions and $schema', () => {
    accepts({
      $schema: './s.json', version: 2, requirements: { tempRange: '-40°C..85°C', qualifications: ['AEC-Q200-G1'], rohs: true },
      parts: [{ ...R1, dnp: true, rohs: true, verified: true, group: 'MCU', rationale: 'x' }, { ref: 'H1', value: 'Hole', noPart: true }, { ref: 'BT1', value: 'LiPo', offBoard: true, singleSource: 'only one' }],
      substitutions: [{ ref: 'R1', wanted: 'a', chosen: '10k', reason: 'c' }],
    });
  });

  it('missing data is a gap, not a schema error', () => {
    accepts(v2({ ref: 'Q1', value: 'X', category: 'transistor', specs: { type: 'n-mosfet' } }));
  });
});

describe('the schema refuses what it can see is wrong', () => {
  it.each<[string, object]>([
    ['an unknown entry key', v2({ ...R1, manufactuer: 'Yageo' })],
    ['an unknown category', v2({ ...R1, category: 'resistr' })],
    ['another category\'s spec, category stated', v2({ ...R1, category: 'resistor', specs: { dielectric: 'X7R' } })],
    ['a part field on an entry', { version: 2, components: { A: {} }, parts: [{ ...R1, component: 'A', mpn: 'X' }] }],
    ['an entry field on a part', { version: 2, components: { A: { footprint: 'L:F' } }, parts: [{ ...R1, component: 'A' }] }],
    ['an alternate\'s misspelled spec', v2({ ...R1, category: 'resistor', alternates: [{ manufacturer: 'V', mpn: 'M', specs: { resistence: '10k' } }] })],
    ['an unknown alternate key', v2({ ...R1, alternates: [{ manufacturer: 'V', mpn: 'M', note: 'x' }] })],
    ['a spec that is not a string', v2({ ...R1, specs: { resistance: 10 } })],
    ['an unknown supplier', v2({ ...R1, suppliers: [{ supplier: 'farnel', partNumber: '1' }] })],
    ['a supplier with no number', v2({ ...R1, suppliers: [{ supplier: 'lcsc', partNumber: ' ' }] })],
    ['an unknown packaging', v2({ ...R1, suppliers: [{ supplier: 'lcsc', partNumber: 'C1', packaging: 'box' }] })],
    ['an unknown qualification', v2({ ...R1, qualifications: ['AEC-Q300'] })],
    ['an unknown MSL', v2({ ...R1, msl: '7' })],
    ['an unknown lifecycle', v2({ ...R1, lifecycle: { status: 'old' } })],
    ['a date written another way', v2({ ...R1, lifecycle: { status: 'active', asOf: '1 Dec 2026' } })],
    ['a grouped refdes', v2({ ...R1, ref: 'R1-R4' })],
    ['a flag written as text', v2({ ...R1, dnp: 'yes' })],
    ['an unknown requirement', { version: 2, requirements: { msl: '1' }, parts: [R1] }],
    ['a misspelled top-level key', { version: 2, requirments: { rohs: true }, parts: [R1] }],
    ['an unsupported version', { version: 3, parts: [R1] }],
  ])('%s', (_, m) => {
    refuses(m);
  });

  it.each<[string, object]>([
    ['another category\'s spec, category from the refdes', v2({ ...R1, specs: { dielectric: 'X7R' } })],
    ['a longer prefix read as itself, not as its first letter', v2({ ref: 'RT1', value: '10k', specs: { composition: 'thick' } })],
    ['a component no list holds', { version: 2, components: {}, parts: [{ ...R1, component: 'NOPE' }] }],
  ])('leaves to the validator what needs an entry and its component together: %s', (_, m) => {
    expect(errorsOf(m)).toHaveLength(1);
    expect(valid(flat(m))).toBe(true);
  });

  it('names the misspelled top-level key and the ones it could be; version 1 ignores extra keys as before', () => {
    expect(errorsOf({ version: 2, requirments: {}, parts: [] })).toEqual(['"requirments" is not a manifest field; a version 2 manifest takes $schema, version, requirements, components, parts, substitutions']);
    expect(errorsOf({ version: 1, requirments: {}, parts: [] })).toEqual([]);
  });
});

describe('what each field says', () => {
  it('says when a field is needed, its condition, and only the values that fit', () => {
    const defs = (manifestSchema() as { $defs: Record<string, { properties: Record<string, { description: string; examples: string[] }> }> }).$defs;
    expect(defs.capacitorSpecs!.properties.ripple!.description).toBe('Ripple current, written with its test frequency and temperature; required for aluminum, polymer');
    expect(defs.capacitorSpecs!.properties.dielectric!.description).toMatch(/^Dielectric \(C0G, .*Z5U for mlcc; PP, PET, PEN, PPS for film\); required for mlcc, film$/);
    expect(defs.resistorSpecs!.properties.type).toMatchObject({ description: 'Resistor type (general, array, current-sense); required', examples: ['general', 'array', 'current-sense'] });
    expect(defs.resistorSpecs!.properties.voltage!.description).toMatch(/; optional$/);
    expect(defs.relaySpecs!.properties.contactRatingAc!.description).toMatch(/; required unless contactRatingDc is given$/);
  });

  it('the docs tables give the rule an alternate is held to', () => {
    const md = fieldReference();
    expect(md).toContain('| `voltage` | rated voltage | required | `25V` | at least |');
    expect(md).toContain('| `rdsOn` | on-resistance | required for n-mosfet, p-mosfet | `45mΩ @ 4.5V` | at most |');
    expect(md).toContain('| `supplyRange` | supply range | optional | `1.8V..3.6V` | covers the range |');
    expect(md).toContain('| `features` | features | optional | `anti-sulfur` | includes all |');
    expect(md).toContain('mlcc: `C0G`');
    expect(md).toMatch(/### varistor\n\nAlways stated/);
    expect(md).toMatch(/### mechanical\n\nAssumed for refdes prefix `H`, `MH`, `FID`, `TP`\.\n\nNo spec fields\./);
  });
});

describe('what the agent is told (stage 3)', () => {
  const tool = (catalog.find((e) => e.name === 'draft_bom') as unknown as { schema: { description: string } }).schema.description;

  it('the tool asks for version 2 in a few lines, and says not to invent data', () => {
    expect(tool).toContain('"version": 2');
    expect(tool).not.toContain('"version": 1');
    expect(tool).toContain('45mΩ @ 4.5V');
    expect(tool).toMatch(/Never invent data/);
    // it is in every request of a run: which fields a category needs comes back with the gaps instead
    expect(tool.length).toBeLessThan(3000);
  });

  it('the part and the entry it shows are accepted, and complete once bought', () => {
    const part = JSON.parse(/Part: (\{.*?\})\. Entry/.exec(tool)![1]!
      .replaceAll('"?:', '":').replace('{"manufacturer", "mpn"}', '{"manufacturer": "Vishay", "mpn": "CRCW060310K0FKEA"}').replace(' or "singleSource": "why none"', '')) as Entry;
    const entry = JSON.parse(/Entry: (\{.*?\});/.exec(tool)![1]!) as Entry;
    const m = { version: 2, components: { [entry.component as string]: part }, parts: [entry] };
    accepts(m);
    expect(checkPartData(parseManifest(JSON.stringify(m)).manifest!).gaps).toEqual([]);
  });

  it('the stage prompt asks for the same', async () => {
    const stage = STAGES.find((s) => s.name === 'part-selection')!;
    const prompt = await (stage.prompt as (...a: never[]) => string | Promise<string>)();
    expect(prompt).toContain('version 2 manifest');
    expect(prompt).toContain('"requirements"');
    expect(prompt).toMatch(/Leave out any field you do not know/);
  });
});
