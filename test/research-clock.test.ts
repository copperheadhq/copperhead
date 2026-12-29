/**
 * The clock is an input (add-part-verification D8): nothing under
 * src/research/ reads the wall clock except clock.ts, so an offline replay and
 * a test can pin `asOf` and every fetch time.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = path.resolve(__dirname, '..', 'src', 'research');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const WALL_CLOCK = /\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)|\bperformance\.now\s*\(/;

describe('the research code reads the clock only through clock.ts', () => {
  it('no other file calls Date.now(), new Date() or performance.now()', () => {
    const files = walk(DIR);
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.filter((f) => path.basename(f) !== 'clock.ts' && WALL_CLOCK.test(code(readFileSync(f, 'utf8'))));
    expect(offenders.map((f) => path.relative(DIR, f))).toEqual([]);
  });

  it('the pattern catches what it bans (positive control)', () => {
    for (const s of ['const t = Date.now();', 'x = new Date()', 'new Date( )']) expect(WALL_CLOCK.test(s)).toBe(true);
    for (const s of ['new Date(ms)', 'new Date(asOf).toISOString()', '// Date.now()']) expect(WALL_CLOCK.test(code(s))).toBe(false);
  });
});
