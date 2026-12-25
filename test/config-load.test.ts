import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configPath, loadConfig } from '../src/config.js';

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

/** A throwaway repo whose `.copperhead/config.json` holds exactly `text`. */
async function repoWith(text: string): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-config-'));
  repos.push(repo);
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await writeFile(configPath(repo), text, 'utf8');
  return repo;
}

describe('loadConfig on a bad config.json', () => {
  it.each(['{ "model": }', ''])('names the file when %j is not valid JSON', async (text) => {
    const repo = await repoWith(text);
    const err = await loadConfig(repo).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyntaxError);
    expect((err as Error).message).toContain(`${configPath(repo)} is not valid JSON: `);
  });

  it.each(['null', '[]', '"x"', '5', 'true'])('refuses %s, which is not an object', async (text) => {
    const repo = await repoWith(text);
    const err = await loadConfig(repo).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyntaxError);
    expect((err as Error).message).toBe(`${configPath(repo)} must hold a JSON object`);
  });

  it('reads a config saved with a UTF-8 byte order mark', async () => {
    expect((await loadConfig(await repoWith('\uFEFF{"docs": "design/"}'))).docs).toBe('design/');
  });

  it.each([
    ['little', Buffer.from('\uFEFF{}', 'utf16le')],
    ['big', Buffer.from('\uFEFF{}', 'utf16le').swap16()],
  ])('says a UTF-16 %s-endian config is UTF-16', async (_order, bytes) => {
    const repo = await repoWith('{}');
    await writeFile(configPath(repo), bytes);
    const err = await loadConfig(repo).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyntaxError);
    expect((err as Error).message).toBe(`${configPath(repo)} is saved as UTF-16; save it as UTF-8`);
  });

  it('still accepts an empty object', async () => {
    expect((await loadConfig(await repoWith('{}'))).schematic).toBeNull();
  });
});
