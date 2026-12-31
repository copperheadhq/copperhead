import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { execa } from 'execa';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, RepoLocks } from '../src/mcp/server.js';
import { runInit } from '../src/memory/scaffold.js';
import { saveConstraint } from '../src/memory/constraints.js';
import { tempFixtureRepo } from './helpers.js';

/**
 * copperhead_sync_resolve (stabilize-mcp-distribution D3) carries the resolve
 * phase that `copperhead_sync` used to run with `resolve: true`. Each scenario
 * here starts from a fixture in a known state — consistent, drifted, or in
 * requirement violation — so every assertion is unconditional. None of them
 * reaches a model: the drift cases stop at the credential or the lock.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const git = async (repo: string, args: string[]): Promise<string> => (await execa('git', args, { cwd: repo })).stdout;

async function initializedRepo(): Promise<string> {
  const { repo, cleanup } = await tempFixtureRepo();
  cleanups.push(cleanup);
  await runInit({ repoRoot: repo, installHooks: false });
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'init docs']);
  return repo;
}

/** BOM.md disagrees with the schematic: resolvable doc drift (AC-7.1's fixture). */
async function driftedRepo(): Promise<string> {
  const repo = await initializedRepo();
  const bom = path.join(repo, 'docs', 'BOM.md');
  await writeFile(bom, (await readFile(bom, 'utf8')).replace('| R1 | 10k |', '| R1 | 47k |'), 'utf8');
  await git(repo, ['commit', '-qam', 'drift R1']);
  return repo;
}

async function connect(repo: string): Promise<Client> {
  const server = createMcpServer({ repoRoot: repo });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => void (await Promise.allSettled([client.close(), server.close()])));
  return client;
}

type Envelope = { ok: boolean; summary: string; data?: unknown; error?: { kind: string; message: string } };
const call = async (client: Client, name: string): Promise<Envelope> =>
  JSON.parse(((await client.callTool({ name, arguments: {} })) as { content: { text: string }[] }).content[0]!.text);

/** Run `fn` with exactly the given model settings and no others. */
async function withModelEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const names = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'COPPERHEAD_MODEL'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
}

describe('copperhead_sync_resolve', () => {
  it('reports a consistent repo as nothing to resolve, with no credential and no commit', async () => {
    const repo = await initializedRepo();
    const head = await git(repo, ['rev-parse', 'HEAD']);
    const client = await connect(repo);
    const env = await withModelEnv({}, () => call(client, 'copperhead_sync_resolve'));
    expect(env.ok, env.summary).toBe(true);
    expect(env.summary).toMatch(/nothing to resolve/);
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head);
  }, 180_000);

  it('never resolves a requirement violation, and changes nothing (truth precedence)', async () => {
    const repo = await initializedRepo();
    // GPIO14 carries KEY_DAH in the fixture; forbidding it is a requirement violation.
    await saveConstraint(repo, 'pins.forbidden_gpio14', { forbidden: ['GPIO14'], source: 'esp32-s3 datasheet', affects: ['U1'] });
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'forbid GPIO14']);
    const head = await git(repo, ['rev-parse', 'HEAD']);
    const client = await connect(repo);
    const env = await withModelEnv({ COPPERHEAD_MODEL: 'gpt-5' }, () => call(client, 'copperhead_sync_resolve'));
    expect(env.ok).toBe(false);
    expect(env.summary).toMatch(/never auto-resolved/);
    expect(env.summary).toContain('GPIO14');
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(repo, ['status', '--porcelain'])).toBe('');
  }, 180_000);

  it('refuses drift with a typed error naming the variables when no model resolves', async () => {
    const repo = await driftedRepo();
    const client = await connect(repo);
    const env = await withModelEnv({}, () => call(client, 'copperhead_sync_resolve'));
    expect(env.ok).toBe(false);
    expect(env.error?.kind).toBe('unavailable');
    expect(env.error?.message).toMatch(/API key|COPPERHEAD_MODEL|--model/i);
    expect(await git(repo, ['status', '--porcelain'])).toBe('');
  }, 180_000);

  it('is refused as busy while another mutating call holds the repo, starting no loop', async () => {
    const repo = await driftedRepo();
    const client = await connect(repo);
    // Stand in for a `copperhead_do` run holding this repo's lock.
    const acquire = vi.spyOn(RepoLocks.prototype, 'tryAcquire').mockReturnValue(false);
    try {
      const env = await withModelEnv({ COPPERHEAD_MODEL: 'gpt-5' }, () => call(client, 'copperhead_sync_resolve'));
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('unavailable');
      expect(env.error?.message).toMatch(/in progress/);
      expect(acquire).toHaveBeenCalledWith(repo);
    } finally {
      acquire.mockRestore();
    }
    expect(await git(repo, ['status', '--porcelain'])).toBe('');
  }, 180_000);
});
