import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// createCopperheadTempDir's failure path needs a marker write that fails, so these tests wrap
// two calls of the fs module. They live in their own file so the wrap never reaches the sweep tests.
vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  return { ...m, writeFile: vi.fn(m.writeFile), rm: vi.fn(m.rm) };
});
import * as fsp from 'node:fs/promises';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCopperheadTempDir } from '../src/util/tmp.js';

const enospc = (): Error => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

describe('createCopperheadTempDir when the marker cannot be written (#359)', () => {
  let root = '';

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'stamp-fail-'));
  });
  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('removes the dir it just made and throws the error', async () => {
    vi.mocked(fsp.writeFile).mockRejectedValueOnce(enospc());

    await expect(createCopperheadTempDir('fail-', root)).rejects.toThrow('ENOSPC');

    expect(await readdir(root)).toEqual([]); // no copperhead-* dir is left, stamped or not
  });

  it('throws the write error, not the cleanup error, when the cleanup fails too', async () => {
    vi.mocked(fsp.writeFile).mockRejectedValueOnce(enospc());
    vi.mocked(fsp.rm).mockRejectedValueOnce(new Error('EBUSY: resource busy or locked'));

    await expect(createCopperheadTempDir('fail-', root)).rejects.toThrow('ENOSPC');

    // best effort: the dir stays, and with no marker the sweep never takes it
    const left = await readdir(root);
    expect(left).toHaveLength(1);
    expect(await readdir(path.join(root, left[0]!))).toEqual([]);
  });
});
