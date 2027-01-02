import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import { COPPERHEAD_RUN_PROTOCOL } from '../src/mcp/surface.js';
import { tempFixtureRepo } from './helpers.js';

/**
 * The stability contract for copperhead-run/1 (stabilize-mcp-distribution,
 * "Stability contract for the MCP surface"), held by a committed snapshot of
 * every tool's input schema beside its schemaVersion.
 *
 * - Removing a tool, or removing, renaming or retyping an input, is a breaking
 *   change. It fails here while the protocol is copperhead-run/1, whatever the
 *   schemaVersion says.
 * - Adding a required input to an existing tool, or making an optional input
 *   required, is breaking too: callers that omit it start failing.
 * - Any other input-schema change must bump the tool's schemaVersion. Then
 *   regenerate the snapshot deliberately:
 *     UPDATE_MCP_SURFACE=1 npx vitest run test/mcp-surface.test.ts
 *   Regeneration still checks the committed snapshot first, so it can record a
 *   bump or a new tool but never a breaking change.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = path.join(ROOT, 'test', 'fixtures', 'mcp', 'surface.json');

interface SnapshotTool {
  schemaVersion: number;
  inputSchema: { properties?: Record<string, { type?: unknown }>; required?: string[]; [k: string]: unknown };
}
interface Snapshot {
  protocol: string;
  tools: Record<string, SnapshotTool>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function liveSurface(): Promise<Snapshot> {
  const { repo, cleanup } = await tempFixtureRepo();
  cleanups.push(cleanup);
  const server = createMcpServer({ repoRoot: repo });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'surface', version: '1' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => void (await Promise.allSettled([client.close(), server.close()])));
  const { tools } = await client.listTools();
  const out: Snapshot = { protocol: COPPERHEAD_RUN_PROTOCOL, tools: {} };
  for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    out.tools[t.name] = {
      schemaVersion: (t._meta as { schemaVersion: number }).schemaVersion,
      inputSchema: t.inputSchema as SnapshotTool['inputSchema'],
    };
  }
  return out;
}

/** Contract violations between a committed snapshot and the live surface. */
export function contractViolations(before: Snapshot, now: Snapshot): string[] {
  const problems: string[] = [];
  if (before.protocol !== now.protocol) return problems; // a new major may break anything
  for (const [name, old] of Object.entries(before.tools)) {
    const cur = now.tools[name];
    if (!cur) {
      problems.push(`${name}: tool removed within ${now.protocol} (breaking; needs a new protocol major)`);
      continue;
    }
    for (const [input, spec] of Object.entries(old.inputSchema.properties ?? {})) {
      const curSpec = cur.inputSchema.properties?.[input];
      if (!curSpec) problems.push(`${name}.${input}: input removed or renamed within ${now.protocol} (breaking)`);
      else if (JSON.stringify(curSpec.type) !== JSON.stringify(spec.type)) {
        problems.push(`${name}.${input}: input retyped within ${now.protocol} (breaking)`);
      }
    }
    for (const input of cur.inputSchema.required ?? []) {
      if ((old.inputSchema.required ?? []).includes(input)) continue;
      problems.push(
        old.inputSchema.properties?.[input]
          ? `${name}.${input}: optional input made required within ${now.protocol} (breaking)`
          : `${name}.${input}: new required input within ${now.protocol} (breaking)`,
      );
    }
    const changed = JSON.stringify(cur.inputSchema) !== JSON.stringify(old.inputSchema);
    if (changed && cur.schemaVersion === old.schemaVersion) {
      problems.push(`${name}: input schema changed without a schemaVersion bump`);
    }
    if (cur.schemaVersion !== old.schemaVersion) {
      problems.push(`${name}: schemaVersion ${old.schemaVersion} -> ${cur.schemaVersion}; ${REGENERATE}`);
    }
  }
  return problems;
}

/** The suffix of the one violation kind that regenerating the snapshot resolves. */
const REGENERATE = 'regenerate the snapshot';

describe('MCP surface stability contract', () => {
  it('matches the committed copperhead-run/1 snapshot', async () => {
    const now = await liveSurface();
    const update = process.env.UPDATE_MCP_SURFACE === '1';
    if (!existsSync(SNAPSHOT)) {
      // A missing snapshot is never recreated silently: that would accept any surface.
      expect(update, `${SNAPSHOT} is missing; create it deliberately with UPDATE_MCP_SURFACE=1`).toBe(true);
      writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`, 'utf8');
      return;
    }
    // Check against the committed snapshot before any regeneration, so an update
    // can record a schemaVersion bump or a new tool but never a breaking change.
    const before = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Snapshot;
    const violations = contractViolations(before, now);
    expect(update ? violations.filter((v) => !v.endsWith(REGENERATE)) : violations).toEqual([]);
    if (update) {
      writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`, 'utf8');
      return;
    }
    // New tools are additive, but the snapshot must still record them.
    expect(Object.keys(now.tools).sort()).toEqual(Object.keys(before.tools).sort());
  });

  it('names the tool and input for each kind of violation', () => {
    const base: Snapshot = {
      protocol: 'copperhead-run/1',
      tools: { t: { schemaVersion: 1, inputSchema: { type: 'object', properties: { a: { type: 'string' } } } } },
    };
    const removed: Snapshot = { ...base, tools: {} };
    expect(contractViolations(base, removed)).toEqual([expect.stringMatching(/^t: tool removed/)]);
    const renamed: Snapshot = {
      ...base,
      tools: { t: { schemaVersion: 2, inputSchema: { type: 'object', properties: { b: { type: 'string' } } } } },
    };
    expect(contractViolations(base, renamed)).toContainEqual(expect.stringMatching(/^t\.a: input removed or renamed/));
    const unbumped: Snapshot = {
      ...base,
      tools: { t: { schemaVersion: 1, inputSchema: { type: 'object', properties: { a: { type: 'string' }, c: { type: 'boolean' } } } } },
    };
    expect(contractViolations(base, unbumped)).toEqual(['t: input schema changed without a schemaVersion bump']);
    const tightened: Snapshot = {
      ...base,
      tools: { t: { schemaVersion: 2, inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } } },
    };
    expect(contractViolations(base, tightened)).toContainEqual(expect.stringMatching(/^t\.a: optional input made required/));
    const newRequired: Snapshot = {
      ...base,
      tools: {
        t: {
          schemaVersion: 2,
          inputSchema: { type: 'object', properties: { a: { type: 'string' }, d: { type: 'string' } }, required: ['d'] },
        },
      },
    };
    expect(contractViolations(base, newRequired)).toContainEqual(expect.stringMatching(/^t\.d: new required input/));
    const newOptional: Snapshot = {
      ...base,
      tools: { t: { schemaVersion: 2, inputSchema: { type: 'object', properties: { a: { type: 'string' }, e: { type: 'number' } } } } },
    };
    expect(contractViolations(base, newOptional)).toEqual(['t: schemaVersion 1 -> 2; regenerate the snapshot']);
    const nextMajor: Snapshot = { protocol: 'copperhead-run/2', tools: {} };
    expect(contractViolations(base, nextMajor)).toEqual([]);
  });
});

describe('surface.ts stays cheap to import (stabilize D1)', () => {
  it('imports neither the MCP SDK nor zod, so capabilities never loads them', () => {
    for (const file of ['src/mcp/surface.ts', 'src/protocol.ts']) {
      const src = readFileSync(path.join(ROOT, file), 'utf8');
      const imports = [...src.matchAll(/^\s*(?:import|export)\b[^'"]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
      for (const spec of imports) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/@modelcontextprotocol|^zod/);
      }
      if (file === 'src/mcp/surface.ts') expect(imports).toEqual(['../protocol.js']);
    }
  });
});
