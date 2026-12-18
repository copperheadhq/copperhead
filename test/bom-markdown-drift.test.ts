import { describe, it, expect } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkDrift } from '../src/memory/drift.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

/** The open-key fixture after `init`, with BOM.md rewritten by `decorate` (one call per data row's cells). */
async function driftWith(decorate: (cells: string[]) => string[]) {
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    await runInit({ repoRoot: repo, installHooks: false });
    const cfg = JSON.parse(await readFile(path.join(repo, '.copperhead', 'config.json'), 'utf8')) as { docs: string; schematic: string };
    const bomPath = path.join(repo, cfg.docs, 'BOM.md');
    const out = (await readFile(bomPath, 'utf8')).split('\n').map((line) => {
      const cells = line.split('|');
      return cells.length > 4 && /^\s*[A-Z]+\d+\s*$/.test(cells[1]!) ? decorate(cells).join('|') : line;
    });
    await writeFile(bomPath, out.join('\n'));
    return await checkDrift(repo, cfg.docs, cfg.schematic);
  } finally {
    await cleanup();
  }
}

describe('check reads Markdown in BOM.md cells as the text it wraps (#663)', () => {
  it('reports no drift when the refdes and footprint are in backticks and the value is bold', async () => {
    const drift = await driftWith((c) => [c[0]!, ` \`${c[1]!.trim()}\` `, ` **${c[2]!.trim()}** `, ` \`${c[3]!.trim()}\` `, ...c.slice(4)]);
    expect(drift).toEqual([]);
  });

  it('decorating the value or the footprint alone is no drift either', async () => {
    expect(await driftWith((c) => [c[0]!, c[1]!, ` **${c[2]!.trim()}** `, ...c.slice(3)])).toEqual([]);
    expect(await driftWith((c) => [c[0]!, c[1]!, c[2]!, ` \`${c[3]!.trim()}\` `, ...c.slice(4)])).toEqual([]);
  });

  it('still reports a real value difference under the decoration', async () => {
    const drift = await driftWith((c) => [c[0]!, c[1]!, c[1]!.trim() === 'R1' ? ' **47k** ' : c[2]!, ...c.slice(3)]);
    expect(drift.map((m) => m.claim)).toContain('R1 value 47k');
  });
});
