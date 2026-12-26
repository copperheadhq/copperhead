import { execa } from 'execa';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.resolve('scripts/score-sheets.ts');
const references = path.resolve('manual-tests/reference-boards');

describe('scoresheets project selection', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'scoresheets-'));
  });
  afterEach(async () => {
    await rm(dir, { force: true, recursive: true });
  });

  async function board(name: string, file: string) {
    await cp(path.join(references, name, 'reference', name + '.kicad_sch'), path.join(dir, file));
  }

  function score(...args: string[]) {
    return execa(process.execPath, ['--import', 'tsx', script, ...args], { reject: false });
  }

  it('scores the project root even when a child sorts first and the checkout was renamed', async () => {
    await board('ldo-demo', 'analog.kicad_sch');
    await board('buck-12v-5v', 'system.kicad_sch');
    await writeFile(path.join(dir, 'system.kicad_pro'), '{}');
    const result = await score(dir, path.join(dir, 'system.kicad_sch'), path.join(dir, 'analog.kicad_sch'));
    expect(result.exitCode).toBe(0);
    const rows = result.stdout.split('\n').slice(1).map((row) => row.trim().split(/\s+/).slice(1));
    expect(rows).toHaveLength(3);
    expect(rows[1]![0]).toBe('24');
    expect(rows[0]).toEqual(rows[1]);
    expect(rows[0]).not.toEqual(rows[2]);
  });

  it('reports missing and ambiguous roots and still scores good inputs', async () => {
    await board('ldo-demo', 'analog.kicad_sch');
    await writeFile(path.join(dir, 'system.kicad_pro'), '{}');
    const other = path.join(dir, 'other');
    await mkdir(other);
    await board('ldo-demo', 'other/a.kicad_sch');
    await board('ldo-demo', 'other/b.kicad_sch');
    const result = await score(dir, other, path.join(dir, 'missing'), path.join(dir, 'analog.kicad_sch'));
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('system.kicad_sch');
    expect(result.stdout).toMatch(/other\s+error\s+multiple/i);
    expect(result.stdout).toMatch(/missing\s+error/);
    expect(result.stdout).toMatch(/analog\s+\d+/);
  });

  it('handles a directory-named sheet and a standalone schematic without a project file', async () => {
    await board('ldo-demo', path.basename(dir) + '.kicad_sch');
    await board('buck-12v-5v', 'another.kicad_sch');
    const sub = path.join(dir, 'sub');
    await mkdir(sub);
    await board('ldo-demo', 'sub/part.kicad_sch');
    const result = await score(dir, sub);
    expect(result.exitCode).toBe(0);
    const rows = result.stdout.split('\n').slice(1).map((row) => row.trim().split(/\s+/).slice(1));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(rows[1]);
  });
});
