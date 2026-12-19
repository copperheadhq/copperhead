import { describe, it, expect } from 'vitest';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { exportFab, hasSingleModeFlag } from '../src/kicad/cli.js';
import { tempFixtureRepo } from './helpers.js';

describe('the DXF outline of the fab package is a file', () => {
  it('hasSingleModeFlag reads the help text of KiCad 9 and later', () => {
    expect(hasSingleModeFlag('  --mode-single   Generates a single file')).toBe(true);
    expect(hasSingleModeFlag('Usage: export dxf [--help] [--output OUTPUT_DIR]')).toBe(false);
  });

  it('exportFab writes outputs/outline.dxf as one file holding the board outline', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const out = path.join(repo, 'outputs');
      const res = await exportFab(path.join(repo, 'hardware', 'open-key.kicad_pcb'), null, out);
      expect(res.produced).toContain('outline.dxf');
      expect(statSync(path.join(out, 'outline.dxf')).isFile()).toBe(true);
      expect(await readFile(path.join(out, 'outline.dxf'), 'utf8')).toMatch(/SECTION/);
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('replaces a folder an earlier export left at that path, instead of failing on it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const out = path.join(repo, 'outputs');
      await mkdir(path.join(out, 'outline.dxf'), { recursive: true });
      const res = await exportFab(path.join(repo, 'hardware', 'open-key.kicad_pcb'), null, out);
      expect(res.produced).toContain('outline.dxf');
      expect(existsSync(path.join(out, 'outline.dxf')) && statSync(path.join(out, 'outline.dxf')).isFile()).toBe(true);
    } finally {
      await cleanup();
    }
  }, 120_000);
});
