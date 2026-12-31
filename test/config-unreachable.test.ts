import { describe, it, expect, afterEach } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(
    repos.splice(0).map(async (r) => {
      await chmod(path.join(r, '.copperhead'), 0o755).catch(() => {});
      await rm(r, { recursive: true, force: true });
    }),
  );
});

async function emptyRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-config-'));
  repos.push(repo);
  return repo;
}

// Root reads through any mode, and Windows has neither modes nor unprivileged symlinks.
const posix = process.platform !== 'win32';
const unprivileged = posix && process.getuid?.() !== 0;

describe('loadConfig on a config that exists but cannot be reached', () => {
  it.runIf(posix)('refuses a dangling config.json symlink', async () => {
    const repo = await emptyRepo();
    await mkdir(path.join(repo, '.copperhead'));
    await symlink('nowhere', path.join(repo, '.copperhead', 'config.json'));
    await expect(loadConfig(repo)).rejects.toThrow(`${path.join(repo, '.copperhead', 'config.json')} is a dangling symlink`);
  });

  it.runIf(posix)('refuses a dangling .copperhead symlink', async () => {
    const repo = await emptyRepo();
    await symlink('nowhere', path.join(repo, '.copperhead'));
    await expect(loadConfig(repo)).rejects.toThrow(`${path.join(repo, '.copperhead')} cannot be read`);
  });

  it('refuses a .copperhead that is not a directory', async () => {
    const repo = await emptyRepo();
    await writeFile(path.join(repo, '.copperhead'), 'x', 'utf8');
    // POSIX fails with ENOTDIR naming config.json; Windows gives ENOENT, and the message names .copperhead.
    await expect(loadConfig(repo)).rejects.toThrow(path.join(repo, '.copperhead'));
  });

  it('names a config.json that is a directory', async () => {
    const repo = await emptyRepo();
    await mkdir(path.join(repo, '.copperhead', 'config.json'), { recursive: true });
    await expect(loadConfig(repo)).rejects.toThrow(`${path.join(repo, '.copperhead', 'config.json')} is a directory`);
  });

  it.runIf(unprivileged)('refuses a .copperhead it may not search', async () => {
    const repo = await emptyRepo();
    await mkdir(path.join(repo, '.copperhead'));
    await writeFile(path.join(repo, '.copperhead', 'config.json'), '{}', 'utf8');
    await chmod(path.join(repo, '.copperhead'), 0o000);
    await expect(loadConfig(repo)).rejects.toThrow('EACCES');
  });

  it('still gives defaults when there is no .copperhead', async () => {
    expect((await loadConfig(await emptyRepo())).schematic).toBeNull();
  });

  it('still gives defaults when .copperhead holds no config.json', async () => {
    const repo = await emptyRepo();
    await mkdir(path.join(repo, '.copperhead'));
    expect((await loadConfig(repo)).schematic).toBeNull();
  });
});
