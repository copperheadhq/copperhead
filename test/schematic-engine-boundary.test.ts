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

describe('schematic engine boundary', () => {
  it('code outside src/schematic-engine/ imports the engine only through its index', async () => {
    const src = path.resolve('src');
    const engineDir = path.join(src, 'schematic-engine');
    const offenders: string[] = [];
    for (const file of await tsFiles(src)) {
      if (file.startsWith(engineDir + path.sep)) continue;
      const text = await readFile(file, 'utf8');
      for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
        const target = path.resolve(path.dirname(file), m[1]!);
        if (target.startsWith(engineDir + path.sep) && path.basename(target) !== 'index.js') {
          offenders.push(`${path.relative(src, file)} -> ${m[1]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
