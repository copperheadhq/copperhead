import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createMcpServer,
  failure,
  runStatus,
  RepoLocks,
  mcpRenderer,
  COPPERHEAD_VERSION,
  COPPERHEAD_RUN_PROTOCOL,
  PIPELINE_TOOL_NAMES,
  TOOL_SCHEMA_VERSIONS,
} from '../src/mcp/server.js';
import { SURFACE, SERVER_INSTRUCTIONS } from '../src/mcp/surface.js';
import { collectCapabilities } from '../src/commands/capabilities.js';
import { createRequire } from 'node:module';
import { registry } from '../src/agent/tools.js';
import { runCheck } from '../src/commands/check.js';
import { runInit } from '../src/memory/scaffold.js';
import { runDoctor } from '../src/commands/doctor.js';
import * as kicad from '../src/kicad/cli.js';
import { tempFixtureRepo } from './helpers.js';

/** Connect an in-process client to a server bound to `repo`. */
async function connect(repo: string): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createMcpServer({ repoRoot: repo });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, close: async () => void (await Promise.allSettled([client.close(), server.close()])) };
}

/** Tool results are a JSON envelope in a single text block. */
function envelopeOf(res: unknown): { ok: boolean; summary: string; data?: unknown; error?: { kind: string; message: string } } {
  const content = (res as { content: { type: string; text: string }[] }).content;
  return JSON.parse(content[0]!.text);
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(): Promise<string> {
  const { repo, cleanup } = await tempFixtureRepo();
  cleanups.push(cleanup);
  return repo;
}

describe('MCP tool surface is the whole surface (spec: opacity)', () => {
  it('lists exactly the pipeline tools and nothing else', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...PIPELINE_TOOL_NAMES].sort());
  });

  it('exposes no file-edit, raw-KiCad, or partial-loop tool', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.name, `${t.name} looks like an operation, not an outcome`).not.toMatch(
        /edit|write|patch|apply|raw|kicad_cli|erc|drc|turn|step|tool_call/i,
      );
    }
  });

  it('accepts no filesystem path into the gated pipeline (surface audit)', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    for (const t of tools) {
      const props = Object.keys(((t.inputSchema as { properties?: object }).properties ?? {}) as object);
      for (const p of props) {
        // `copperhead_init --path` selects where to *look* for a project. It is
        // the one permitted path input, and it is permitted only because
        // runInit routes it through resolveInRepo — the traversal test below
        // holds that to account. Nothing else may take a path at all: a path
        // input is how an opaque surface stops being opaque.
        if (t.name === 'copperhead_init' && p === 'path') continue;
        expect(p, `${t.name}.${p} accepts a path`).not.toMatch(/path|file|dir|glob/i);
      }
    }
  });

  it('carries a schema version on every tool', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect((t._meta as { schemaVersion?: number } | undefined)?.schemaVersion).toBe(
        TOOL_SCHEMA_VERSIONS[t.name as keyof typeof TOOL_SCHEMA_VERSIONS],
      );
    }
  });
});

describe('the surface is stable and reported through the run protocol (stabilize D2)', () => {
  it('reports the package version as serverInfo.version and names copperhead-run/1', async () => {
    const repo = await fixture();
    const server = createMcpServer({ repoRoot: repo });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    cleanups.push(async () => void (await Promise.allSettled([client.close(), server.close()])));
    const pkg = createRequire(import.meta.url)('../package.json') as { version: string };
    expect(client.getServerVersion()).toEqual({ name: 'copperhead', version: pkg.version });
    expect(COPPERHEAD_VERSION).toBe(pkg.version);
    expect(client.getInstructions()).toContain(COPPERHEAD_RUN_PROTOCOL);
    // Stabilizing was a deliberate edit; this keeps it from quietly reverting.
    expect(client.getInstructions()).not.toMatch(/EXPERIMENTAL|unstable/i);
  });

  it('carries the protocol beside the schema version in every tool _meta', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t._meta).toEqual({
        schemaVersion: TOOL_SCHEMA_VERSIONS[t.name as keyof typeof TOOL_SCHEMA_VERSIONS],
        protocol: 'copperhead-run/1',
      });
    }
  });

  it('agrees with the mcp block of copperhead capabilities (spec: server and handshake agree)', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    const report = await collectCapabilities({
      commands: [],
      deps: { kicadVersion: async () => null, gitVersion: async () => null, openspecVersion: async () => null },
    });
    const fromServer = tools
      .map((t) => ({ name: t.name, schemaVersion: (t._meta as { schemaVersion: number }).schemaVersion, annotations: t.annotations }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const fromHandshake = report.mcp.tools
      .map(({ name, schemaVersion, annotations }) => ({ name, schemaVersion, annotations }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(fromServer).toEqual(fromHandshake);
    expect(report.mcp.protocol).toBe(report.protocol);
  });
});

describe('tool annotations state each tool\'s effects (stabilize D5)', () => {
  const expected: Record<string, { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }> = {
    copperhead_check: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    copperhead_sync: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    copperhead_doctor: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    copperhead_init: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    copperhead_do: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    copperhead_sync_resolve: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };

  it('annotates every tool with a title and its real effects, under 64-character names', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
    for (const t of tools) {
      expect(t.name.length, t.name).toBeLessThanOrEqual(64);
      expect(t.title, `${t.name} title`).toBeTruthy();
      expect(t.annotations?.title, `${t.name} annotations.title`).toBe(t.title);
      const { title: _title, ...hints } = t.annotations ?? {};
      expect(hints, t.name).toEqual(expected[t.name]);
    }
  });
});

describe('descriptions describe behavior only (stabilize D6)', () => {
  // Phrasing that steers a host model away from its own tools. The directory
  // rejects it in tool descriptions; the companion skill is where that advice lives.
  const DIRECTIVES = [/instead of/i, /only way/i, /do not use/i, /never edit/i, /call this first/i, /you must/i];

  it('carries no directive about other tools in any description or the instructions', () => {
    const texts: [string, string][] = [
      ['instructions', SERVER_INSTRUCTIONS],
      ...SURFACE.map((t): [string, string] => [t.name, t.description]),
    ];
    for (const [where, text] of texts) {
      for (const d of DIRECTIVES) expect(text, `${where} matches ${d}`).not.toMatch(d);
    }
  });

  it('says on every mutating tool what it changes and what it needs', () => {
    for (const t of SURFACE.filter((s) => !s.annotations.readOnlyHint)) {
      expect(t.description, t.name).toMatch(/Requires|requires/);
    }
    for (const t of SURFACE.filter((s) => s.needsModel)) {
      expect(t.description, t.name).toMatch(/model provider/);
    }
  });
});

describe('the pipeline is unreachable from inside the loop (design D9)', () => {
  it('registers none of the pipeline tools in the agent capability catalog', () => {
    for (const name of PIPELINE_TOOL_NAMES) {
      expect(registry.get(name), `${name} is reachable by the agent loop`).toBeUndefined();
    }
  });
});

describe('results cannot carry secrets (spec: shared envelope)', () => {
  it('redacts an API key that reaches a result', () => {
    const res = failure('exception', 'provider rejected sk-abcdefghijklmnopqrstuvwxyz012345');
    expect(JSON.stringify(res)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz012345');
    expect(res.summary).toContain('[REDACTED]');
  });
});

describe('copperhead_check', () => {
  it.each([
    {
      board: 'hardware/missing.kicad_pcb',
      ok: false,
      summary: 'configured board hardware/missing.kicad_pcb is missing',
    },
    { board: null, ok: true, summary: 'check passed' },
  ])('reports the configured board state: $board', async ({ board, ok, summary }) => {
    const repo = await fixture();
    await mkdir(path.join(repo, '.copperhead'), { recursive: true });
    await writeFile(path.join(repo, '.copperhead/config.json'), JSON.stringify({ schematic: null, board }));
    const version = vi.spyOn(kicad, 'kicadCliVersion').mockResolvedValue('10.0.8');
    try {
      const { client, close } = await connect(repo);
      cleanups.push(close);
      const res = await client.callTool({ name: 'copperhead_check', arguments: {} });
      const env = envelopeOf(res);
      expect(env.ok).toBe(ok);
      expect(env.summary).toBe(summary);
      expect(env.data).toMatchObject({ ok, boardMissing: board, drc: null });
      expect(res.isError).toBe(ok ? undefined : true);
    } finally {
      version.mockRestore();
    }
  });

  it('matches runCheck on the same repo state (parity)', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const direct = await runCheck(repo, () => {});
    const res = await client.callTool({ name: 'copperhead_check', arguments: {} });
    expect(envelopeOf(res).data).toEqual(JSON.parse(JSON.stringify(direct)));
  });

  it('runs with no API key present', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const saved = { o: process.env.OPENAI_API_KEY, a: process.env.ANTHROPIC_API_KEY };
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const env = envelopeOf(await client.callTool({ name: 'copperhead_check', arguments: {} }));
      expect(env.data).toBeDefined();
      expect(env.error).toBeUndefined();
    } finally {
      if (saved.o !== undefined) process.env.OPENAI_API_KEY = saved.o;
      if (saved.a !== undefined) process.env.ANTHROPIC_API_KEY = saved.a;
    }
  });
});

describe('key handling degrades honestly (design D4)', () => {
  it('refuses copperhead_do with a typed error naming the missing variable, starting no run', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const saved = { o: process.env.OPENAI_API_KEY, a: process.env.ANTHROPIC_API_KEY, m: process.env.COPPERHEAD_MODEL };
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.COPPERHEAD_MODEL;
    try {
      const env = envelopeOf(await client.callTool({ name: 'copperhead_do', arguments: { request: 'rename R1 to R10' } }));
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('unavailable');
      expect(env.error?.message).toMatch(/API key|COPPERHEAD_MODEL|--model/i);
    } finally {
      if (saved.o !== undefined) process.env.OPENAI_API_KEY = saved.o;
      if (saved.a !== undefined) process.env.ANTHROPIC_API_KEY = saved.a;
      if (saved.m !== undefined) process.env.COPPERHEAD_MODEL = saved.m;
    }
  });
});

describe('copperhead_sync', () => {
  it('is verify-only and changes nothing', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const env = envelopeOf(await client.callTool({ name: 'copperhead_sync', arguments: {} }));
    expect(env.data).toHaveProperty('resolvable');
    expect(env.data).toHaveProperty('violations');
  });

  it('refuses the old resolve input by naming copperhead_sync_resolve, running nothing (stabilize D3)', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const probe = vi.spyOn(kicad, 'kicadCliVersion');
    try {
      const env = envelopeOf(await client.callTool({ name: 'copperhead_sync', arguments: { resolve: true } }));
      expect(env.ok).toBe(false);
      expect(env.error?.kind).toBe('validation');
      expect(env.error?.message).toContain('copperhead_sync_resolve');
      // Refused before any phase: not even the kicad-cli preflight ran.
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });

  it('refuses any other unexpected input instead of silently dropping it', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const env = envelopeOf(await client.callTool({ name: 'copperhead_sync', arguments: { fix: 'all' } }));
    expect(env.error?.kind).toBe('validation');
    expect(env.error?.message).toContain('fix');
  });
});

// copperhead_sync_resolve's scenarios need fixtures in known states; see mcp-sync-resolve.test.ts.

describe('run status mapping (design D6)', () => {
  const base = { summary: '', transcriptDir: '/t', filesTouched: [], stats: {}, cacheHits: 0 } as never;
  it('maps a committed run', () => {
    expect(runStatus({ ...(base as object), outcome: 'success', exitPath: 'done', commit: 'abc' } as never, false)).toBe(
      'committed',
    );
  });
  it('reports a dry run as its own status rather than a commit', () => {
    expect(runStatus({ ...(base as object), outcome: 'success', exitPath: 'done', commit: null } as never, true)).toBe(
      'dry_run',
    );
  });
  it('maps a refusal', () => {
    expect(
      runStatus({ ...(base as object), outcome: 'refused', exitPath: 'refused', commit: null } as never, false),
    ).toBe('refused');
  });
  it('maps every other failure to rolled_back, because the snapshot is restored', () => {
    for (const exitPath of ['repair-cycles-exhausted', 'turn-budget-exhausted', 'provider-error', 'stalled'] as const) {
      expect(runStatus({ ...(base as object), outcome: 'failure', exitPath, commit: null } as never, false)).toBe(
        'rolled_back',
      );
    }
  });
});

describe('mutating tools are serialized per repo (spec: serialization)', () => {
  it('admits one holder at a time and releases on the way out', () => {
    const locks = new RepoLocks();
    expect(locks.tryAcquire('/a')).toBe(true);
    expect(locks.tryAcquire('/a')).toBe(false);
    expect(locks.isBusy('/a')).toBe(true);
    locks.release('/a');
    expect(locks.isBusy('/a')).toBe(false);
    expect(locks.tryAcquire('/a')).toBe(true);
  });

  it('locks per repo, so an unrelated repo is never blocked', () => {
    const locks = new RepoLocks();
    expect(locks.tryAcquire('/a')).toBe(true);
    expect(locks.tryAcquire('/b')).toBe(true);
  });

  it('rejects a concurrent mutating call with a typed busy error', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    // Two inits fired together: whichever loses the lock must come back as a
    // typed `unavailable`, never as a protocol error and never interleaved.
    // Asserted unconditionally — an earlier version only checked inside an
    // `if`, so deleting the lock entirely still passed it green.
    //
    // The overlap is made deterministic instead of left to timing. Each call
    // awaits a `kicad-cli` probe before it tries the lock, and init itself is
    // quick, so a slow probe let one call acquire, finish and release before
    // the other arrived; both then succeeded and this test flaked. Holding
    // every release until both calls have answered keeps the winner's lock
    // taken for as long as the loser can still reach it.
    const realRelease = RepoLocks.prototype.release;
    const held: (() => void)[] = [];
    const releasedAfterDocs: boolean[] = [];
    const release = vi
      .spyOn(RepoLocks.prototype, 'release')
      .mockImplementation(function (this: RepoLocks, root: string) {
        // Holding the release must not hide one that comes too early: record
        // whether the run had already written its docs when it let go.
        releasedAfterDocs.push(existsSync(path.join(root, 'docs', 'SPEC.md')));
        held.push(() => realRelease.call(this, root));
      });
    try {
      const results = await Promise.all([
        client.callTool({ name: 'copperhead_init', arguments: {} }),
        client.callTool({ name: 'copperhead_init', arguments: {} }),
      ]);
      const envs = results.map(envelopeOf);
      const busy = envs.filter((e) => !e.ok && e.error?.kind === 'unavailable');
      expect(busy, 'one of two concurrent mutating calls must be refused as busy').toHaveLength(1);
      expect(busy[0]!.error!.message).toMatch(/in progress/i);
      expect(envs.filter((e) => e.ok), 'the other must succeed').toHaveLength(1);
      // Only the holder releases: the refused call returned before taking the lock.
      expect(release).toHaveBeenCalledTimes(1);
      expect(releasedAfterDocs, 'the lock must stay held until the run has written its docs').toEqual([true]);
    } finally {
      release.mockRestore();
      for (const run of held.splice(0)) run();
    }
    // The held release really frees the repo, so the next mutating call runs.
    const after = envelopeOf(await client.callTool({ name: 'copperhead_init', arguments: {} }));
    expect(after.ok, 'the lock must be released once the run is over').toBe(true);
  });
});

describe('copperhead_check over a configured repo runs real ERC', () => {
  it('reports ERC on an initialized project and still matches runCheck', async () => {
    const repo = await fixture();
    await runInit({ repoRoot: repo, force: false, installHooks: false });
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const direct = await runCheck(repo, () => {});
    // The fixture is a real KiCad project, so init wires up a schematic and
    // this path exercises kicad-cli rather than the skip branch.
    expect(direct.erc).not.toBeNull();
    const env = envelopeOf(await client.callTool({ name: 'copperhead_check', arguments: {} }));
    expect(env.data).toEqual(JSON.parse(JSON.stringify(direct)));
  });
});

describe('copperhead_doctor', () => {
  it('reports the environment without a credential and without changing anything', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const saved = { o: process.env.OPENAI_API_KEY, a: process.env.ANTHROPIC_API_KEY };
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const env = envelopeOf(await client.callTool({ name: 'copperhead_doctor', arguments: {} }));
      expect(env.error).toBeUndefined();
      expect((env.data as { checks: unknown[] }).checks.length).toBeGreaterThan(0);
    } finally {
      if (saved.o !== undefined) process.env.OPENAI_API_KEY = saved.o;
      if (saved.a !== undefined) process.env.ANTHROPIC_API_KEY = saved.a;
    }
  });

  it('matches runDoctor on the same repo', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const direct = await runDoctor({ repoRoot: repo });
    const env = envelopeOf(await client.callTool({ name: 'copperhead_doctor', arguments: {} }));
    // Check names and statuses are the contract; details can carry timings.
    const names = (r: { checks: { name: string }[] }) => r.checks.map((c) => c.name);
    expect(names(env.data as { checks: { name: string }[] })).toEqual(names(direct));
  });

  it('never carries a credential value into its result', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-doctorleak0123456789abcdefghij';
    try {
      const raw = JSON.stringify(await client.callTool({ name: 'copperhead_doctor', arguments: {} }));
      expect(raw).not.toContain('sk-doctorleak0123456789abcdefghij');
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
  });
});

describe('copperhead_init cannot be pointed outside the repo (AC-4.2)', () => {
  it('refuses a search path that escapes the repo root and writes nothing', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const before = existsSync(path.join(repo, '.copperhead/config.json'));
    const env = envelopeOf(await client.callTool({ name: 'copperhead_init', arguments: { path: '../..' } }));
    expect(env.ok).toBe(false);
    expect(env.error?.kind).toBe('validation');
    expect(env.error?.message).toMatch(/escapes repo root/i);
    // and it must not have scaffolded anything on the way to refusing
    expect(existsSync(path.join(repo, '.copperhead/config.json'))).toBe(before);
  });

  it('refuses an absolute search path', async () => {
    const repo = await fixture();
    const { client, close } = await connect(repo);
    cleanups.push(close);
    const env = envelopeOf(await client.callTool({ name: 'copperhead_init', arguments: { path: '/etc' } }));
    expect(env.ok).toBe(false);
    expect(env.error?.kind).toBe('validation');
  });
});

describe('mcpRenderer bridges loop progress onto MCP notifications', () => {
  const collect = (): { sink: (u: { message: string; progress: number }) => void; seen: { message: string; progress: number }[] } => {
    const seen: { message: string; progress: number }[] = [];
    return { sink: (u) => void seen.push(u), seen };
  };

  it('emits a monotonically rising counter, never a fake percentage', () => {
    const { sink, seen } = collect();
    const r = mcpRenderer(sink);
    r.turnStart(1, 40, 10, 20);
    r.toolResult('read_file', 'ok', true);
    r.heartbeat({ elapsedMs: 1000, streamedChars: 0 });
    r.finish('done');
    expect(seen.map((s) => s.progress)).toEqual([1, 2, 3, 4]);
    // no `total` is ever sent: the loop cannot know how many turns a run takes
    expect(seen.every((s) => !('total' in s))).toBe(true);
  });

  it('names the turn and the tool so a host shows real progress', () => {
    const { sink, seen } = collect();
    const r = mcpRenderer(sink);
    r.turnStart(3, 40, 0, 0);
    r.toolResult('run_erc', 'ERC ✓', true);
    expect(seen[0]!.message).toContain('3/40');
    expect(seen[1]!.message).toContain('run_erc');
    expect(seen[1]!.message).toContain('ERC ✓');
  });

  it('does not emit for log or status, which carry no progress', () => {
    const { sink, seen } = collect();
    const r = mcpRenderer(sink);
    r.log('some line');
    r.status('thinking');
    r.status(null);
    expect(seen).toHaveLength(0);
  });

  it('survives a sink that throws only where the loop would notice', () => {
    // A host that disconnected mid-run must not take the run down with it.
    const r = mcpRenderer(() => {
      throw new Error('host went away');
    });
    expect(() => r.turnStart(1, 40, 0, 0)).toThrow();
  });
});
