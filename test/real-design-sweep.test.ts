import { execa } from 'execa';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.resolve('scripts/draft-real-designs.ts');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

describe('real-design sweep', () => {
  let root: string;
  let corpus: string;
  let out: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'real-designs-'));
    corpus = path.join(root, 'corpus');
    out = path.join(root, 'manual-tests/runs/real-designs');
    await mkdir(path.join(corpus, 'empty'), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  function sweep(...projects: string[]) {
    // A missing exporter must be a failed measurement, even on hosts with KiCad installed.
    return execa(process.execPath, ['--import', tsx, script, ...projects], {
      cwd: root,
      env: { COPPERHEAD_CORPUS_DIR: corpus, PATH: root },
      reject: false,
    });
  }

  it('reports export errors, visits later projects and identifies missing selections', async () => {
    await mkdir(path.join(corpus, 'broken'));
    await writeFile(path.join(corpus, 'broken', 'test.kicad_sch'), '(kicad_sch)');
    const result = await sweep('broken', 'empty', 'absent');
    expect(result.exitCode).toBe(1);
    const summary = await readFile(path.join(out, 'SUMMARY.md'), 'utf8');
    expect(summary).toContain('broken: ERROR');
    expect(summary).toContain('kicad-cli');
    expect(summary).toContain('empty: no root schematic');
    expect(summary).toContain('absent: no matching project');
  });

  it('writes a summary even if the first sweep has no usable project', async () => {
    const result = await sweep();
    expect(result.exitCode).toBe(1);
    expect(await readFile(path.join(out, 'SUMMARY.md'), 'utf8')).toContain('empty: no root schematic');
  });
});
