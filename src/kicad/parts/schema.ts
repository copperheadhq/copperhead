/**
 * What the version 2 manifest may say, generated from the registry for the two
 * readers that cannot run the validator: an editor (JSON Schema draft 2020-12,
 * design D17) and a person (the field tables on the docs site). Both committed
 * files are compared with these functions by test, so neither can fall behind
 * the registry.
 *
 * The schema never refuses a value the validator accepts: it reports unknown
 * keys, JSON types and closed lists, and leaves units, gaps and rules between
 * entries to `copperhead parts check`.
 */

import { CATEGORIES, REGISTRY, enumValues, fieldsOf, type FieldKind, type FieldSpec, type PartCategory } from './categories.js';
import { TEMP_RANGE } from './data.js';
import { LIFECYCLES, MSL_LEVELS, PACKAGINGS, QUALIFICATIONS, SUPPLIER_IDS } from './manifest.js';

type Json = { [k: string]: unknown };

/** A regex for any of `words` in any case, spaces around it allowed, as the parser reads them. `dash` is what may stand for a "-". */
function anyCase(words: readonly string[], opts: { blank?: boolean; dash?: string } = {}): string {
  const one = (w: string): string => [...w].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c === '-' ? (opts.dash ?? c) : c)).join('');
  return `^\\s*(${words.map(one).join('|')})${opts.blank ? '?' : ''}\\s*$`;
}

/** A closed list: the plain words, which an editor offers, or the same word in another case. */
const oneOfWords = (words: readonly string[], description: string, opts: { blank?: boolean; dash?: string } = {}): Json => ({
  description,
  anyOf: [{ enum: [...words] }, { type: 'string', pattern: anyCase(words, opts) }],
});

const text = (description: string, ...examples: string[]): Json => ({ type: 'string', description, ...(examples.length ? { examples } : {}) });
const filled = (description: string, ...examples: string[]): Json => ({ ...text(description, ...examples), pattern: '\\S' });
const flag = (description: string): Json => ({ type: 'boolean', description });

/** The values a field takes, when it is a closed list. */
const wordsOf = (t: FieldKind): string[] | null => (t.kind === 'enum' ? enumValues(t) : null);

/** Which discriminator values make a field required: `'always'`, the values, or none. */
function requiredFor(category: PartCategory, name: string): 'always' | string[] {
  const spec = REGISTRY[category];
  if (spec.required.some((x) => x.name === name)) return 'always';
  return (spec.when ?? []).filter((w) => w.require?.includes(name)).flatMap((w) => w.is);
}

/** "required", "required for mlcc, film", "one of these two is required", or "optional". */
function need(category: PartCategory, name: string): string {
  const r = requiredFor(category, name);
  if (r === 'always') return 'required';
  const rest = (set: readonly string[]): string => `unless ${set.filter((n) => n !== name).join(' or ')} is given`;
  const set = REGISTRY[category].oneOf?.find((s) => s.includes(name));
  if (set) return `required ${rest(set)}`;
  const some = (REGISTRY[category].when ?? []).flatMap((w) => (w.oneOf ?? []).filter((s) => s.includes(name)).map((s) => `for ${w.is.join(', ')} ${rest(s)}`));
  const all = [...(r.length ? [`for ${r.join(', ')}`] : []), ...some];
  return all.length ? `required ${all.join('; ')}` : 'optional';
}

/** The values each kind of part may use, for a list only some of which fits each ("C0G, X7R for mlcc; PP for film"). */
function limits(category: PartCategory, name: string): [kinds: string, values: readonly string[]][] {
  return (REGISTRY[category].when ?? []).flatMap((w): [string, readonly string[]][] => (w.restrict?.[name] ? [[w.is.join(', '), w.restrict[name]]] : []));
}

function conditionsOf(field: FieldSpec): string {
  return field.type.kind === 'conditioned' ? field.type.conditions.map((c) => c.label).join(' and ') : '';
}

function specSchema(category: PartCategory, field: FieldSpec): Json {
  const words = wordsOf(field.type);
  const at = conditionsOf(field);
  const limited = limits(category, field.name).map(([kinds, values]) => `${values.join(', ')} for ${kinds}`).join('; ');
  return text(
    `${field.label[0]!.toUpperCase()}${field.label.slice(1)}${words ? ` (${limited || words.join(', ')})` : ''}${at ? `, written with its ${at}` : ''}; ${need(category, field.name)}`,
    ...(words ?? [field.example]),
  );
}

const defName = (category: PartCategory): string => `${category}Specs`;

/** The entries a category's spec keys apply to: those stating it, and those stating none whose refdes implies it. */
function appliesTo(category: PartCategory): Json {
  const stated = { required: ['category'], properties: { category: { type: 'string', pattern: anyCase([category]) } } };
  const { infer } = REGISTRY[category];
  if (!infer.length) return stated;
  const unstated = { anyOf: [{ not: { required: ['category'] } }, { properties: { category: { type: 'string', pattern: '^\\s*$' } } }] };
  return { anyOf: [stated, { ...unstated, properties: { ref: { type: 'string', pattern: `${anyCase(infer).replace(/\\s\*\$$/, '')}\\d` } } }] };
}

/** The JSON Schema of `docs/parts.intent.json` version 2. */
export function manifestSchema(): Json {
  const qualifications = { type: 'array', items: oneOfWords(QUALIFICATIONS, 'A qualification the part is listed under', { dash: '(-|\\s+)' }) };
  const tempRange = (what: string): Json => text(what, TEMP_RANGE.example);
  const entry: Json = {
    type: 'object',
    required: ['ref', 'value'],
    additionalProperties: false,
    properties: {
      ref: { type: 'string', pattern: '^\\s*[A-Za-z]+\\d+[A-Za-z]?\\s*$', description: 'One reference designator; one entry per part, never a group like C5-C8', examples: ['U1', 'R12'] },
      category: oneOfWords(CATEGORIES, 'What kind of part this is; may be left out when the refdes says so (R, C, L, D, Q, U...)', { blank: true }),
      manufacturer: text('Who makes the part', 'Yageo'),
      mpn: text('The manufacturer part number, exactly as ordered', 'RC0603FR-0710KL'),
      value: text('The component value as drawn on the schematic; never a description', '10k', 'STM32F103C8T6'),
      group: text('The SUBSYSTEMS.md heading this part belongs to'),
      libId: text('The KiCad symbol', 'Device:R'),
      footprint: text('The KiCad footprint', 'Resistor_SMD:R_0603_1608Metric'),
      package: text('A passive\'s package, instead of libId and footprint', '0603', 'SOD-123'),
      suppliers: {
        type: 'array',
        description: 'Where the part is bought, with that supplier\'s own part number',
        items: {
          type: 'object',
          required: ['supplier', 'partNumber'],
          additionalProperties: false,
          properties: {
            supplier: oneOfWords(SUPPLIER_IDS, 'jlcpcb and lcsc both take the LCSC number'),
            partNumber: filled('The supplier\'s part number; for jlcpcb and lcsc, C and digits', 'C25804'),
            packaging: oneOfWords(PACKAGINGS, 'How it is delivered', { blank: true }),
          },
        },
      },
      alternates: {
        type: 'array',
        description: 'Other makers\' parts that can replace this one; whatever an alternate states must be as good',
        items: {
          type: 'object',
          required: ['manufacturer', 'mpn'],
          additionalProperties: false,
          properties: {
            manufacturer: filled('Who makes the alternate'),
            mpn: filled('Its part number'),
            specs: { type: 'object', description: 'Its ratings, in the same fields as the part\'s', additionalProperties: { type: 'string' } },
            tempRange: tempRange('Its operating temperature range'),
            qualifications,
          },
        },
      },
      singleSource: text('Why the part has no alternate; instead of "alternates"'),
      specs: { type: 'object', description: 'Ratings with their units; the fields depend on the category', additionalProperties: { type: 'string' } },
      tempRange: tempRange('Operating temperature range'),
      qualifications,
      msl: oneOfWords(MSL_LEVELS, 'Moisture sensitivity level', { blank: true }),
      rohs: flag('The part is RoHS compliant'),
      lifecycle: {
        type: 'object',
        description: 'Where the part stood when it was chosen; "obsolete" is an error',
        required: ['status'],
        additionalProperties: false,
        properties: {
          status: oneOfWords(LIFECYCLES, 'nrnd: not recommended for new designs; ltb: last-time buy'),
          asOf: { type: 'string', pattern: '^\\s*(\\d{4}-\\d{2}-\\d{2})?\\s*$', description: 'The day it was read', examples: ['2026-12-01'] },
          source: text('Where it was read'),
        },
      },
      rationale: text('Why this part'),
      verified: flag('The part number was checked against a datasheet; false renders it UNVERIFIED'),
      dnp: flag('Not fitted: kept in the manifest, ordered nowhere; the schematic symbol must say the same'),
      offBoard: flag('Bought, but not placed on the board (a battery with leads, a cable)'),
      noPart: flag('On the board, with nothing to buy (a mounting hole, a fiducial)'),
      verification: { description: 'Reserved' },
    },
    allOf: CATEGORIES.map((c) => ({
      if: appliesTo(c),
      then: { properties: { specs: { $ref: `#/$defs/${defName(c)}` }, alternates: { items: { properties: { specs: { $ref: `#/$defs/${defName(c)}` } } } } } },
    })),
  };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'copperhead parts manifest, version 2',
    description: 'docs/parts.intent.json. Generated from copperhead\'s part registry. Units, missing fields and agreement between entries are checked by `copperhead parts check`.',
    type: 'object',
    required: ['version', 'parts'],
    additionalProperties: false,
    properties: {
      $schema: text('This schema, so an editor can check the file'),
      version: { const: 2 },
      requirements: {
        type: 'object',
        description: 'What the board needs of every part on it',
        additionalProperties: false,
        properties: { tempRange: { ...filled('Every part must cover this range', '-40°C..85°C') }, qualifications, rohs: flag('Every part must be RoHS compliant') },
      },
      parts: { type: 'array', description: 'One entry per refdes', items: { $ref: '#/$defs/part' } },
      substitutions: {
        type: 'array',
        description: 'Parts that replaced one the design asked for',
        items: { type: 'object', required: ['ref', 'wanted', 'chosen', 'reason'], properties: { ref: filled('The refdes'), wanted: filled('The part asked for'), chosen: filled('The part used'), reason: filled('Why') } },
      },
    },
    $defs: {
      part: entry,
      ...Object.fromEntries(
        CATEGORIES.map((c) => [defName(c), { type: 'object', additionalProperties: false, properties: Object.fromEntries(fieldsOf(c).map((x) => [x.name, specSchema(c, x)])) }]),
      ),
    },
  };
}

export const SCHEMA_FILE = 'schemas/parts-intent.v2.schema.json';

/** The schema file's text: what `parts schema` prints and the package ships. */
export const manifestSchemaText = (): string => `${JSON.stringify(manifestSchema(), null, 2)}\n`;

/** What a substitute's value must be, in words. */
function ruleText(field: FieldSpec): string {
  const r = field.rule;
  if (typeof r === 'object') return 'the same, or a better grade';
  return { eq: 'the same', atLeast: 'at least', atMost: 'at most', contains: field.type.kind === 'range' ? 'covers the range' : 'includes all' }[r];
}

/** One table per category, for the docs site. */
export function fieldReference(): string {
  const cell = (s: string): string => s.replace(/\|/g, '\\|');
  const out: string[] = [];
  for (const c of CATEGORIES) {
    const { infer } = REGISTRY[c];
    const fields = fieldsOf(c);
    out.push(`### ${c}`, '', infer.length ? `Assumed for refdes prefix ${infer.map((p) => `\`${p}\``).join(', ')}.` : 'Always stated: no refdes prefix implies it.', '');
    if (!fields.length) {
      out.push('No spec fields.', '');
      continue;
    }
    out.push('| Field | Meaning | Needed | Example or values | An alternate must be |', '| --- | --- | --- | --- | --- |');
    for (const x of fields) {
      const code = (values: readonly string[]): string => values.map((w) => `\`${cell(w)}\``).join(', ');
      const limited = limits(c, x.name).map(([kinds, values]) => `${kinds}: ${code(values)}`).join('; ');
      out.push(`| \`${x.name}\` | ${cell(x.label)} | ${need(c, x.name)} | ${limited || code(wordsOf(x.type) ?? [x.example])} | ${ruleText(x)} |`);
    }
    out.push('');
  }
  return out.join('\n').trimEnd();
}

/** The required fields of every category on one line each, for the agent's tool description. */
export function requiredFieldsBrief(): string {
  const show = (x: FieldSpec, allowed?: readonly string[]): string => {
    const words = allowed ?? wordsOf(x.type);
    return `${x.name} ${words ? words.join('/') : `"${x.example}"`}`;
  };
  return CATEGORIES.flatMap((c) => {
    const spec = REGISTRY[c];
    const named = (names: readonly string[], restrict: Readonly<Record<string, readonly string[]>> = {}): string => names.map((n) => show(fieldsOf(c).find((x) => x.name === n)!, restrict[n])).join(', ');
    const rest = [
      ...(spec.when ?? []).filter((w) => w.require?.length).map((w) => `${w.is.join('/')}: + ${[named(w.require!, w.restrict), ...(w.oneOf ?? []).map((s) => `one of ${named(s)}`)].join(', and ')}`),
      ...(spec.oneOf ?? []).map((s) => `and one of ${named(s)}`),
    ];
    return spec.required.length ? [`${c}: ${[spec.required.map((x) => show(x)).join(', '), ...rest].join('; ')}.`] : [];
  }).join(' ');
}
