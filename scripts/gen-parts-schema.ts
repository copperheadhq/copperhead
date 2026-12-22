/**
 * Regenerate the files derived from the part registry: the JSON Schema the
 * package ships and the field tables on the docs site. Run it after changing
 * `src/kicad/parts/categories.ts`; `test/parts-schema.test.ts` fails until you do.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_FILE, fieldReference, manifestSchemaText } from '../src/kicad/parts/schema.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, 'schemas'), { recursive: true });
await writeFile(path.join(root, SCHEMA_FILE), manifestSchemaText());

const page = path.join(root, 'docs/src/content/docs/reference/parts-manifest.md');
const [start, end] = ['<!-- generated: fields -->', '<!-- /generated -->'];
const md = await readFile(page, 'utf8');
const [a, b] = [md.indexOf(start), md.indexOf(end)];
if (a < 0 || b < a) throw new Error(`no generated block in ${page}`);
await writeFile(page, `${md.slice(0, a + start.length)}\n\n${fieldReference()}\n\n${md.slice(b)}`);
console.log(`wrote ${SCHEMA_FILE} and the field tables`);
