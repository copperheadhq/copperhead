import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { COPPERHEAD_VERSION, PIPELINE_TOOL_NAMES } from '../src/mcp/server.js';
import { readFileSync, existsSync } from 'node:fs';
import { tempFixtureRepo } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The in-memory suite proves the tool contracts; this one proves the transport.
 * A single stray `console.log` anywhere under `copperhead mcp` corrupts the
 * JSON-RPC stream, and the only way to catch that is to speak the real protocol
 * down a real pipe: the handshake below cannot complete unless stdout carried
 * nothing but JSON-RPC.
 */
describe('copperhead mcp over real stdio', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('completes a handshake and serves the pipeline tools with stdout uncorrupted', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    cleanups.push(cleanup);
    const transport = new StdioClientTransport({
      command: 'npx',
      args: ['tsx', 'src/cli.ts', 'mcp', '--repo', repo],
      cwd: ROOT,
      env: { ...process.env, NO_COLOR: '1' } as Record<string, string>,
    });
    const client = new Client({ name: 'stdio-test', version: '1' });
    await client.connect(transport);
    cleanups.push(async () => void (await client.close().catch(() => {})));

    expect(client.getServerVersion()?.version).toBe(COPPERHEAD_VERSION);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...PIPELINE_TOOL_NAMES].sort());

    // A real tool call round-trips too, so the stream survives past the
    // handshake and through a result large enough to span several chunks.
    const res = await client.callTool({ name: 'copperhead_check', arguments: {} });
    const envelope = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
    expect(envelope).toHaveProperty('summary');
    expect(envelope).toHaveProperty('data');
  }, 180_000);

  it('diagnoses a broken kicad-cli instead of failing opaquely (design D10)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    cleanups.push(cleanup);
    // Shadow kicad-cli with a shim that always fails, so the environment looks
    // broken to every tool. doctor must still answer; check must not pretend to.
    const shimDir = await mkdtemp(path.join(tmpdir(), 'copperhead-shim-'));
    const shim = path.join(shimDir, 'kicad-cli');
    await writeFile(shim, '#!/bin/sh\necho "kicad-cli: simulated failure" >&2\nexit 1\n', 'utf8');
    await chmod(shim, 0o755);
    cleanups.push(() => rm(shimDir, { recursive: true, force: true }));

    const transport = new StdioClientTransport({
      command: 'npx',
      args: ['tsx', 'src/cli.ts', 'mcp', '--repo', repo],
      cwd: ROOT,
      env: { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ''}`, NO_COLOR: '1' } as Record<string, string>,
    });
    const client = new Client({ name: 'stdio-doctor', version: '1' });
    await client.connect(transport);
    cleanups.push(async () => void (await client.close().catch(() => {})));

    const doctor = JSON.parse(
      (
        (await client.callTool({ name: 'copperhead_doctor', arguments: {} })) as { content: { text: string }[] }
      ).content[0]!.text,
    );
    const kicadCheck = (doctor.data.checks as { name: string; status: string }[]).find((c) =>
      /kicad/i.test(c.name),
    );
    expect(kicadCheck, 'doctor reported no kicad-cli check at all').toBeDefined();
    expect(kicadCheck!.status).toBe('fail');

    // Every other tool gates on kicad-cli and must say so with a typed error.
    const check = JSON.parse(
      (
        (await client.callTool({ name: 'copperhead_check', arguments: {} })) as { content: { text: string }[] }
      ).content[0]!.text,
    );
    expect(check.ok).toBe(false);
    expect(check.error.kind).toBe('unavailable');
  }, 180_000);
});

describe('copperhead mcp as a plugin host launches it (stabilize D7)', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('serves CLAUDE_PROJECT_DIR with no --repo, reports the package version, and uses a host-supplied key without leaking it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    cleanups.push(cleanup);
    const env: Record<string, string> = { ...(process.env as Record<string, string>), NO_COLOR: '1' };
    for (const n of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'COPPERHEAD_MODEL']) delete env[n];
    const key = 'sk-ant-hostsupplied0123456789abcdef';
    Object.assign(env, {
      CLAUDE_PROJECT_DIR: repo,
      COPPERHEAD_HOST_ANTHROPIC_API_KEY: key,
      // Unset plugin options reach the server as literal placeholders.
      COPPERHEAD_HOST_OPENAI_API_KEY: '${user_config.openai_api_key}',
      COPPERHEAD_HOST_MODEL: '',
    });
    const transport = new StdioClientTransport({ command: 'npx', args: ['tsx', 'src/cli.ts', 'mcp'], cwd: ROOT, env });
    const client = new Client({ name: 'stdio-plugin-host', version: '1' });
    await client.connect(transport);
    cleanups.push(async () => void (await client.close().catch(() => {})));

    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
    expect(client.getServerVersion()?.version).toBe(pkg.version);
    expect(client.getInstructions()).toContain('copperhead-run/1');

    const raw = (
      (await client.callTool({ name: 'copperhead_doctor', arguments: {} })) as { content: { text: string }[] }
    ).content[0]!.text;
    expect(raw).not.toContain(key);
    const doctor = JSON.parse(raw);
    const provider = (doctor.data.checks as { name: string; status: string; detail: string }[]).find(
      (c) => c.name === 'provider',
    );
    // The one real credential resolves: the placeholder was not counted as a second.
    expect(provider?.status, provider?.detail).toBe('ok');
    expect(provider?.detail).not.toMatch(/ambiguous/);

    // It served the host's project, not the cwd it was launched from (ROOT):
    // init writes the docs scaffold into CLAUDE_PROJECT_DIR and nowhere else.
    const rootHadSpec = existsSync(path.join(ROOT, 'docs', 'SPEC.md'));
    const init = JSON.parse(
      ((await client.callTool({ name: 'copperhead_init', arguments: {} })) as { content: { text: string }[] }).content[0]!
        .text,
    );
    expect(init.ok, init.summary).toBe(true);
    expect(existsSync(path.join(repo, 'docs', 'SPEC.md'))).toBe(true);
    expect(existsSync(path.join(ROOT, 'docs', 'SPEC.md'))).toBe(rootHadSpec);
  }, 180_000);
});

describe('copperhead --help (cli-surface: mcp command)', () => {
  it('lists mcp without an experimental marker', async () => {
    const { execa } = await import('execa');
    const res = await execa('npx', ['tsx', 'src/cli.ts', '--help'], { cwd: ROOT, env: { ...process.env, NO_COLOR: '1' } });
    // Commander wraps long descriptions onto indented continuation lines.
    const lines = res.stdout.split('\n');
    const at = lines.findIndex((l) => /^\s{2}mcp\b/.test(l));
    expect(at, 'mcp is missing from --help').toBeGreaterThanOrEqual(0);
    let end = at + 1;
    while (end < lines.length && /^\s{4,}\S/.test(lines[end]!)) end++;
    const line = lines.slice(at, end).join(' ').replace(/\s+/g, ' ');
    expect(line).not.toMatch(/experimental/i);
    expect(line).toContain('copperhead-run/1');
  }, 60_000);
});
