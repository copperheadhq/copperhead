import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** Every .ts file under `dir`, recursively. */
async function tsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await tsFiles(p)));
    else if (entry.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * Relative module specifiers a file loads: `import … from`, `export … from`,
 * a bare side-effect `import '…'`, and a dynamic `import('…')`.
 */
function relativeImports(text: string): string[] {
  return [...text.matchAll(/(?:from\s+|import\s*\(?\s*)['"](\.[^'"]+)['"]/g)].map((m) => m[1]!);
}

describe('schematic engine boundary', () => {
  it('code outside src/schematic-engine/ imports the engine only through its index', async () => {
    const src = path.resolve('src');
    const engineDir = path.join(src, 'schematic-engine');
    const offenders: string[] = [];
    for (const file of await tsFiles(src)) {
      if (file.startsWith(engineDir + path.sep)) continue;
      const text = await readFile(file, 'utf8');
      for (const spec of relativeImports(text)) {
        const target = path.resolve(path.dirname(file), spec);
        if (target.startsWith(engineDir + path.sep) && path.basename(target) !== 'index.js') {
          offenders.push(`${path.relative(src, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('sees every form of import, side-effect imports included', () => {
    const text = [
      "import { draftSchematic } from '../schematic-engine/draft.js';",
      "export { uuidv5 } from '../util/uuid.js';",
      "import '../schematic-engine/engine.js';",
      "const m = await import('../schematic-engine/ir.js');",
      "import type { ResolvedSymbol } from '../schematic-engine/index.js';",
      "import path from 'node:path';",
    ].join('\n');
    expect(relativeImports(text)).toEqual([
      '../schematic-engine/draft.js',
      '../util/uuid.js',
      '../schematic-engine/engine.js',
      '../schematic-engine/ir.js',
      '../schematic-engine/index.js',
    ]);
  });
});
