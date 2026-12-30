import { it, expect } from 'vitest';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { runAgentLoop } from '../src/agent/loop.js';
import { tempFixtureRepo } from './helpers.js';

it('stashes interrupted edits and restores the pre-existing dirty tree', async () => {
  const { repo, cleanup } = await tempFixtureRepo();
  const controller = new AbortController();
  const partial = path.join(repo, 'half-done.md');
  const original = path.join(repo, 'brief.md');
  try {
    await writeFile(original, 'mine');
    const result = await runAgentLoop({
      repoRoot: repo, request: 'create pipeline stage: spec-seed', model: 'gpt-5',
      allowDirty: true, signal: controller.signal, log: () => {},
      provider: {
        name: 'scripted',
        async chat() {
          await writeFile(partial, 'in progress');
          controller.abort();
          return new Promise<never>(() => {});
        },
      },
    });
    expect(result.exitPath).toBe('interrupted');
    await expect(readFile(partial)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(original, 'utf8')).toBe('mine');
    const { stdout } = await execa('git', ['stash', 'show', '-u', '-p'], { cwd: repo });
    expect(stdout).toContain('+in progress');
  } finally {
    await cleanup();
  }
});
