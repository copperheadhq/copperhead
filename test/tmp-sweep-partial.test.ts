import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// A removal that stops halfway needs an rm that fails on one entry, so these tests wrap that
// call of the fs module. They live in their own file so the wrap never reaches the other sweep tests.
let stuck = true;
vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  return {
    ...m,
    rm: vi.fn(async (p: Parameters<typeof m.rm>[0], o?: Parameters<typeof m.rm>[1]) => {
      if (stuck && String(p).endsWith('stuck')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return m.rm(p, o);
    }),
  };
});
import * as fsp from 'node:fs/promises';
import { mkdtemp, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCopperheadTempDir, sweepStaleTempDirs } from '../src/util/tmp.js';

describe('sweepStaleTempDirs when a removal stops halfway (#359)', () => {
  let root = '';

  beforeEach(async () => {
    stuck = true;
    root = await mkdtemp(path.join(tmpdir(), 'sweep-partial-'));
  });
  afterEach(async () => {
    stuck = false;
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('keeps the marker until everything else is gone, so a later sweep finishes the job', async () => {
    const dir = await createCopperheadTempDir('half-', root);
    await mkdir(path.join(dir, 'stuck'));
    await writeFile(path.join(dir, 'stuck', 'a.txt'), 'x');
    await writeFile(path.join(dir, 'erc.json'), '{}');
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await utimes(dir, old, old);

    // the first sweep cannot remove the entry called "stuck": nothing is reported removed
    expect(await sweepStaleTempDirs(Date.now(), undefined, root)).toEqual([]);
    expect(await readdir(dir)).toContain('.copperhead-owned-temp'); // still marked, so still ours

    // the removal that did happen touched the dir, so it is fresh again: two hours later, with the obstacle gone,
    // the next sweep removes the rest
    stuck = false;
    await utimes(dir, old, old);
    expect(await sweepStaleTempDirs(Date.now(), undefined, root)).toEqual([dir]);
    expect(await readdir(root)).toEqual([]);
  });
});
