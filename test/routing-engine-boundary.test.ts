import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * add-autoroute-stage design D0: the routing engine is a folder behind one
 * public API. Code under src/ outside the folder imports only its index.ts,
 * and the engine is LLM-free and network-free (it runs a local router as a
 * subprocess and nothing else).
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const ENGINE = path.join(SRC, 'routing-engine');

/** Every file under `dir` with one of `exts`, recursively. */
async function filesUnder(dir: string, exts: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(p, exts)));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(p);
  }
  return out;
}

/**
 * Relative specifiers a module imports: `from '…'` (imports and re-exports),
 * `import('…')`, and bare side-effect `import '…'`.
 */
export function relativeImports(text: string): string[] {
  return [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/g)].map((m) => m[1]!);
}

/** The imports of `file` (text `text`) that reach into the engine other than through its index. */
export function boundaryOffenders(file: string, text: string, engineDir = ENGINE): string[] {
  if (file.startsWith(engineDir + path.sep)) return [];
  return relativeImports(text).filter((spec) => {
    const target = path.resolve(path.dirname(file), spec);
    return target.startsWith(engineDir + path.sep) && target !== path.join(engineDir, 'index.js');
  });
}

describe('routing engine boundary (design D0)', () => {
  it('code outside src/routing-engine/ imports the engine only through its index', async () => {
    const offenders: string[] = [];
    for (const file of await filesUnder(SRC, ['.ts'])) {
      for (const spec of boundaryOffenders(file, await readFile(file, 'utf8'))) offenders.push(`${path.relative(SRC, file)} -> ${spec}`);
    }
    expect(offenders).toEqual([]);
  });

  it('catches every import form, the side-effect one included', () => {
    const caller = path.join(SRC, 'commands', 'create.ts');
    expect(boundaryOffenders(caller, "import { routeBoard } from '../routing-engine/route.js';")).toEqual(['../routing-engine/route.js']);
    expect(boundaryOffenders(caller, "export { routeBoard } from '../routing-engine/route.js';")).toEqual(['../routing-engine/route.js']);
    expect(boundaryOffenders(caller, "const m = await import('../routing-engine/splice.js');")).toEqual(['../routing-engine/splice.js']);
    expect(boundaryOffenders(caller, "import '../routing-engine/adapters/freerouting.js';")).toEqual(['../routing-engine/adapters/freerouting.js']);
    expect(boundaryOffenders(caller, "import { routeBoard } from '../routing-engine/index.js';")).toEqual([]);
    // a nested index is still an internal
    expect(boundaryOffenders(caller, "import x from '../routing-engine/adapters/index.js';")).toEqual(['../routing-engine/adapters/index.js']);
    // inside the engine anything goes
    expect(boundaryOffenders(path.join(ENGINE, 'route.ts'), "import { spliceRoutedCopper } from './splice.js';")).toEqual([]);
  });

  it('nothing in src/kicad/ imports the engine (dependencies run one way)', async () => {
    const back: string[] = [];
    for (const file of await filesUnder(path.join(SRC, 'kicad'), ['.ts'])) {
      for (const spec of relativeImports(await readFile(file, 'utf8'))) {
        if (path.resolve(path.dirname(file), spec).startsWith(ENGINE + path.sep)) back.push(`${path.relative(SRC, file)} -> ${spec}`);
      }
    }
    expect(back).toEqual([]);
  });
});

describe('routing engine is LLM-free and network-free (design D0)', () => {
  it('no engine module imports a provider, an agent module, or a network API', async () => {
    const files = await filesUnder(ENGINE, ['.ts', '.py']);
    expect(files.map((f) => path.relative(ENGINE, f))).toContain('index.ts');
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      const rel = path.relative(ROOT, file);
      expect(text, rel).not.toMatch(/providers\/|openai|anthropic|node:https?|node:net|node:dgram|\bfetch\(|undici|axios|urllib|requests|socket/i);
      for (const spec of relativeImports(text)) {
        const target = path.resolve(path.dirname(file), spec);
        expect(target.startsWith(path.join(SRC, 'agent') + path.sep), `${rel} -> ${spec}`).toBe(false);
        expect(target.startsWith(path.join(SRC, 'capabilities') + path.sep), `${rel} -> ${spec}`).toBe(false);
      }
    }
  });
});

describe('check never routes (AC-24.27)', () => {
  it('nothing reachable from src/commands/check.ts imports the routing engine', async () => {
    const seen = new Set<string>();
    const queue = [path.join(SRC, 'commands', 'check.ts')];
    const reached: string[] = [];
    while (queue.length) {
      const file = queue.shift()!;
      if (seen.has(file)) continue;
      seen.add(file);
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      for (const spec of relativeImports(text)) {
        const target = path.resolve(path.dirname(file), spec).replace(/\.js$/, '.ts');
        if (target.startsWith(ENGINE + path.sep)) reached.push(`${path.relative(SRC, file)} -> ${spec}`);
        else queue.push(target);
      }
    }
    expect(seen.size).toBeGreaterThan(5); // the walk really followed imports
    expect(reached).toEqual([]);
  });
});
