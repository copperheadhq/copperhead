import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { pruneHistoryDir } from '../../src/util/tmp.js';
import { mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('pruneHistoryDir', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), 'copperhead-test-' + Math.random().toString(36).slice(2));
    await mkdir(join(testDir, '.history'), { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it('prunes old files exceeding the limit based on mtime', async () => {
    const historyDir = join(testDir, '.history');
    
    // Create 5 files with slight delays to ensure different mtimes
    for (let i = 0; i < 5; i++) {
      await writeFile(join(historyDir, `file${i}.txt`), `data ${i}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    // Prune keeping only the 2 newest
    const pruned = await pruneHistoryDir(testDir, 2);
    expect(pruned).toBe(3);

    const remaining = await readdir(historyDir);
    expect(remaining.length).toBe(2);
    // The newest should be file3.txt and file4.txt
    expect(remaining.sort()).toEqual(['file3.txt', 'file4.txt'].sort());
  });

  it('does nothing if under the limit', async () => {
    const historyDir = join(testDir, '.history');
    await writeFile(join(historyDir, `file1.txt`), `data`);
    const pruned = await pruneHistoryDir(testDir, 5);
    expect(pruned).toBe(0);
  });
});
