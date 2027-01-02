/**
 * `copperhead mcp` — a stdio MCP server exposing the gated pipeline to MCP
 * hosts as six opaque, outcome-level tools (add-mcp-server design D1).
 *
 * The security boundary is tool granularity, not prompt wording. Hosts get
 * `check`, `sync`, `sync_resolve`, `do` and `init` as whole-pipeline
 * invocations, plus the read-only `doctor` probe, and nothing finer: no
 * file-edit tool, no raw KiCad tool, no way to drive one step of the loop.
 * There is therefore no sequence of MCP calls that skips the spec gate or the
 * verification gate, because every mutating path runs the same loop the CLI
 * runs. Safety rails are inherited rather than restated — this module is a
 * transport adapter over the existing command entry points, and deliberately
 * owns no policy of its own.
 *
 * Names, titles, descriptions, annotations and schema versions come from the
 * surface table in surface.ts, which `copperhead capabilities` also reads, so
 * the two can never report different surfaces (stabilize-mcp-distribution D1).
 *
 * Two rails are enforced here because they are properties of the transport
 * rather than of the pipeline: stdout carries only the JSON-RPC stream (every
 * human-readable byte goes to stderr, or the protocol corrupts), and mutating
 * calls are serialized per repo *within this server process*. That lock is
 * in-memory, so it does not interlock two separately spawned servers or a
 * concurrent CLI run — those are held apart by the loop's own dirty-tree
 * preflight, not by this.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

import { loadConfig, resolveModel, type ModelSource } from '../config.js';
import { runCheck } from '../commands/check.js';
import { syncVerify, syncResolve, formatSyncReport } from '../commands/sync.js';
import { runInit, InitError } from '../memory/scaffold.js';
import { SandboxError } from '../util/paths.js';
import { runDoctor } from '../commands/doctor.js';
import { runAgentLoop, type RunResult } from '../agent/loop.js';
import { kicadCliVersion } from '../kicad/cli.js';
import { seal, type ToolResult, type ToolErrorKind } from '../agent/envelope.js';
import { plainRenderer, type ProgressRenderer } from '../agent/render.js';
import {
  COPPERHEAD_RUN_PROTOCOL,
  PIPELINE_TOOL_NAMES,
  SERVER_INSTRUCTIONS,
  TOOL_SCHEMA_VERSIONS,
  surfaceTool,
  type PipelineToolName,
} from './surface.js';

export { COPPERHEAD_RUN_PROTOCOL, PIPELINE_TOOL_NAMES, TOOL_SCHEMA_VERSIONS, type PipelineToolName };

/**
 * The copperhead package version. It is both `serverInfo.version` — MCP defines
 * that field as the implementation's version — and the version run metadata
 * records (AC-8.1). The surface's own identity is the run protocol
 * (COPPERHEAD_RUN_PROTOCOL), reported in the instructions, in each tool's
 * `_meta`, and by `copperhead capabilities` (stabilize-mcp-distribution D2).
 */
export const COPPERHEAD_VERSION = (
  createRequire(import.meta.url)('../../package.json') as { version: string }
).version;

/** Human-readable output goes to stderr; stdout belongs to JSON-RPC alone. */
const note = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/** A sealed failure envelope. `seal` redacts, so a key can never ride out. */
export function failure(kind: ToolErrorKind, message: string): ToolResult {
  return seal({ ok: false, summary: message, error: { kind, message } });
}

/**
 * Resolve the model for an LLM-backed tool, converting the two ways model
 * resolution can fail into typed errors a host agent can act on: no credential
 * at all, and two credentials with nothing to choose between them. Neither is
 * an exception — a host that cannot run `do` should be told why in a result.
 */
async function resolveModelOrFail(
  repoRoot: string,
): Promise<{ model: string; source: ModelSource } | { error: ToolResult }> {
  try {
    const config = await loadConfig(repoRoot);
    const { model, source } = resolveModel(undefined, config);
    return { model, source };
  } catch (err) {
    // `unavailable` rather than `validation`: the call was well-formed, the
    // environment just cannot serve it.
    return { error: failure('unavailable', (err as Error).message) };
  }
}

/** kicad-cli is a hard precondition for every tool, exactly as in the CLI. */
async function requireKicad(): Promise<{ version: string } | { error: ToolResult }> {
  try {
    return { version: await kicadCliVersion() };
  } catch (err) {
    return {
      error: failure(
        'unavailable',
        `kicad-cli is not available: ${(err as Error).message}. Install KiCad 9+ and ensure kicad-cli is on PATH.`,
      ),
    };
  }
}

/**
 * Mutating tools are serialized per repo. Rejecting rather than queueing is
 * deliberate: a `do` run can take minutes, and a host blocked on an invisible
 * queue looks hung, while a typed busy error is something an agent can relay
 * and retry. Concurrent `check` calls are unrestricted — they mutate nothing.
 */
export class RepoLocks {
  private readonly busy = new Set<string>();

  tryAcquire(repoRoot: string): boolean {
    if (this.busy.has(repoRoot)) return false;
    this.busy.add(repoRoot);
    return true;
  }

  release(repoRoot: string): void {
    this.busy.delete(repoRoot);
  }

  isBusy(repoRoot: string): boolean {
    return this.busy.has(repoRoot);
  }
}

/** Progress sink: what the server needs from a host to report a long run. */
export interface ProgressSink {
  (update: { message: string; progress: number }): void;
}

/**
 * A ProgressRenderer that mirrors loop progress onto MCP progress
 * notifications. `progress` is a monotonically rising count of observed events
 * rather than a percentage: the loop cannot know how many turns a run will take,
 * and inventing a denominator would be a worse lie than an open-ended counter.
 */
export function mcpRenderer(sink: ProgressSink): ProgressRenderer {
  let ticks = 0;
  const emit = (message: string): void => {
    ticks += 1;
    sink({ message, progress: ticks });
  };
  const base = plainRenderer((line) => {
    note(line);
  });
  return {
    log: (line) => {
      base.log(line);
    },
    turnStart: (turn, maxTurns, tokensIn, tokensOut) => {
      base.turnStart(turn, maxTurns, tokensIn, tokensOut);
      emit(`turn ${turn}/${maxTurns}`);
    },
    toolResult: (name, firstLine, ok, viewHint) => {
      base.toolResult(name, firstLine, ok, viewHint);
      emit(`${name}: ${firstLine}`);
    },
    status: (text) => {
      base.status(text);
    },
    heartbeat: (info) => {
      base.heartbeat(info);
      emit('working');
    },
    finish: (line) => {
      base.finish(line);
      emit(line);
    },
  };
}

/**
 * Map a finished run onto the status vocabulary hosts see. `rolled_back` is the
 * honest default for every non-success exit path that is not a refusal: the
 * loop restores its git snapshot on the way out, so "the run failed" and "the
 * tree is back where it started" are the same fact.
 */
export function runStatus(res: RunResult, dryRun: boolean): 'committed' | 'rolled_back' | 'refused' | 'dry_run' {
  if (res.outcome === 'refused') return 'refused';
  if (res.outcome === 'success') return dryRun ? 'dry_run' : 'committed';
  return 'rolled_back';
}

export interface ServerOptions {
  repoRoot: string;
}

/**
 * Build the server and register the tools. Exported separately from
 * `startMcpServer` so tests can drive the tool surface without a transport.
 */
export function createMcpServer(opts: ServerOptions): McpServer {
  const { repoRoot } = opts;
  const locks = new RepoLocks();

  const server = new McpServer(
    { name: 'copperhead', version: COPPERHEAD_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const toMcp = (result: ToolResult): { content: { type: 'text'; text: string }[]; isError?: boolean } => ({
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    ...(result.ok ? {} : { isError: true }),
  });

  /** The registration fields the surface table owns for `name`. */
  const described = (name: PipelineToolName) => {
    const t = surfaceTool(name);
    return {
      title: t.title,
      description: t.description,
      annotations: { ...t.annotations },
      _meta: { schemaVersion: t.schemaVersion, protocol: COPPERHEAD_RUN_PROTOCOL },
    };
  };

  /** Inputs a no-argument tool was called with, so it can refuse them by name. */
  const unexpectedKeys = (args: unknown): string[] =>
    args && typeof args === 'object' ? Object.keys(args as Record<string, unknown>) : [];

  server.registerTool(
    'copperhead_check',
    { ...described('copperhead_check'), inputSchema: {} },
    async () => {
      const kicad = await requireKicad();
      if ('error' in kicad) return toMcp(kicad.error);
      try {
        const res = await runCheck(repoRoot, (s) => {
          note(s);
        });
        return toMcp(
          seal({
            ok: res.ok,
            summary: res.boardMissing
              ? `configured board ${res.boardMissing} is missing`
              : res.ok
                ? 'check passed'
                : 'check found violations',
            viewHint: 'diagnostic',
            data: res,
          }),
        );
      } catch (err) {
        return toMcp(failure('exception', (err as Error).message));
      }
    },
  );

  server.registerTool(
    'copperhead_doctor',
    { ...described('copperhead_doctor'), inputSchema: {} },
    async () => {
      // Deliberately no requireKicad() preflight. A missing kicad-cli is the
      // single most likely thing a host needs told about, and gating this tool
      // on it would make the diagnostic fail in exactly the case it exists for;
      // runDoctor probes kicad-cli and reports it as a failed check instead.
      try {
        const report = await runDoctor({ repoRoot });
        const failed = report.checks.filter((c) => c.status === 'fail');
        return toMcp(
          seal({
            ok: report.ok,
            summary: report.ok
              ? 'environment is ready'
              : `${failed.length} check(s) failed: ${failed.map((c) => c.name).join(', ')}`,
            viewHint: 'diagnostic',
            data: report,
          }),
        );
      } catch (err) {
        return toMcp(failure('exception', (err as Error).message));
      }
    },
  );

  server.registerTool(
    'copperhead_init',
    {
      ...described('copperhead_init'),
      inputSchema: {
        path: z.string().optional().describe('where to look for KiCad files, relative to the repo root'),
      },
    },
    async ({ path: searchPath }) => {
      const kicad = await requireKicad();
      if ('error' in kicad) return toMcp(kicad.error);
      if (!locks.tryAcquire(repoRoot)) {
        return toMcp(failure('unavailable', 'another copperhead run is in progress for this repo; retry shortly'));
      }
      try {
        const res = await runInit({
          repoRoot,
          ...(searchPath ? { searchPath } : {}),
          force: false,
          installHooks: true,
        });
        const refused = res.refused.length > 0;
        return toMcp(
          seal({
            ok: !refused,
            summary: refused
              ? `init refused ${res.refused.length} hand-edited doc(s)`
              : `init wrote ${res.created.length} file(s)`,
            viewHint: 'mutation',
            data: res,
          }),
        );
      } catch (err) {
        // A missing schematic is the user's situation, not a crash: report it
        // as a validation failure so the host can ask for a path.
        // A missing schematic and a path that escapes the repo are both the
        // caller's situation, not a crash: report them as validation failures
        // so the host can correct the input rather than retrying blindly.
        const kind: ToolErrorKind =
          err instanceof InitError || err instanceof SandboxError ? 'validation' : 'exception';
        return toMcp(failure(kind, (err as Error).message));
      } finally {
        locks.release(repoRoot);
      }
    },
  );

  server.registerTool(
    'copperhead_do',
    {
      ...described('copperhead_do'),
      inputSchema: {
        request: z.string().min(1).describe('the change request, in natural language'),
        dry_run: z.boolean().optional().describe('propose the change and write nothing'),
      },
    },
    async ({ request, dry_run: dryRun }, extra) => {
      const kicad = await requireKicad();
      if ('error' in kicad) return toMcp(kicad.error);
      const resolved = await resolveModelOrFail(repoRoot);
      if ('error' in resolved) return toMcp(resolved.error);
      if (!locks.tryAcquire(repoRoot)) {
        return toMcp(failure('unavailable', 'another copperhead run is in progress for this repo; retry shortly'));
      }
      const progressToken = extra?._meta?.progressToken;
      const sink: ProgressSink = (update): void => {
        if (progressToken === undefined) return;
        void extra
          ?.sendNotification({
            method: 'notifications/progress',
            params: { progressToken, progress: update.progress, message: update.message },
          })
          .catch(() => {
            // A host that stopped listening must not fail the run.
          });
      };
      try {
        const res = await runAgentLoop({
          repoRoot,
          request,
          model: resolved.model,
          // allowDirty is deliberately not exposed: it is a safety rail, and a
          // tool input that switches a rail off is a rail a host can bypass.
          allowDirty: false,
          dryRun: dryRun ?? false,
          // No confirm callback and no budget-extension prompt: there is no
          // human on this transport, so the loop must fail rather than block.
          interactive: false,
          renderer: mcpRenderer(sink),
          meta: {
            command: 'do',
            modelSource: resolved.source,
            version: COPPERHEAD_VERSION,
            kicadCliVersion: kicad.version,
          },
        });
        const status = runStatus(res, dryRun ?? false);
        return toMcp(
          seal({
            // A rollback is a successful tool call whose result says the run
            // did not land (design D6). Only `refused` is reported as not-ok,
            // because that is the pipeline declining rather than failing.
            ok: status !== 'refused',
            summary: `${status}: ${res.summary}`,
            viewHint: 'mutation',
            data: {
              status,
              commit: res.commit,
              filesTouched: res.filesTouched,
              transcriptDir: res.transcriptDir,
              exitPath: res.exitPath,
              stats: res.stats,
            },
          }),
        );
      } catch (err) {
        return toMcp(failure('exception', (err as Error).message));
      } finally {
        locks.release(repoRoot);
      }
    },
  );

  server.registerTool(
    'copperhead_sync',
    // A loose object, not a raw empty shape: zod's default object strips unknown
    // keys, so a caller still passing the old `resolve: true` would silently get
    // a verify-only run back as ok. Keeping the keys lets the handler refuse
    // them with an error that names where resolution moved (design D3).
    { ...described('copperhead_sync'), inputSchema: z.looseObject({}) },
    async (args) => {
      const extra = unexpectedKeys(args);
      if (extra.length) {
        return toMcp(
          failure(
            'validation',
            extra.includes('resolve')
              ? 'copperhead_sync takes no inputs and only reports drift. To fix resolvable drift, call ' +
                  'copperhead_sync_resolve (resolve moved there in copperhead-run/1).'
              : `copperhead_sync takes no inputs; got ${extra.join(', ')}`,
          ),
        );
      }
      const kicad = await requireKicad();
      if ('error' in kicad) return toMcp(kicad.error);
      try {
        const report = await syncVerify(repoRoot);
        return toMcp(seal({ ok: true, summary: formatSyncReport(report), viewHint: 'diagnostic', data: report }));
      } catch (err) {
        return toMcp(failure('exception', (err as Error).message));
      }
    },
  );

  server.registerTool(
    'copperhead_sync_resolve',
    { ...described('copperhead_sync_resolve'), inputSchema: {} },
    async (_args, extra) => {
      const kicad = await requireKicad();
      if ('error' in kicad) return toMcp(kicad.error);
      let report;
      try {
        report = await syncVerify(repoRoot);
      } catch (err) {
        return toMcp(failure('exception', (err as Error).message));
      }
      const verdict = (summary: string, ok = true): ToolResult =>
        seal({ ok, summary, viewHint: 'diagnostic', data: report });

      // Truth precedence (design D14): a requirement violation is never
      // silently resolved, so the resolve phase does not start when one exists.
      if (report.violations.length) {
        return toMcp(
          verdict(
            `${report.violations.length} requirement violation(s) found; these are never auto-resolved. ` +
              `Resolve them by hand or change the requirement.\n\n${formatSyncReport(report)}`,
            false,
          ),
        );
      }
      if (!report.resolvable.length) return toMcp(verdict('design state is consistent; nothing to resolve'));

      const resolved = await resolveModelOrFail(repoRoot);
      if ('error' in resolved) return toMcp(resolved.error);
      if (!locks.tryAcquire(repoRoot)) {
        return toMcp(failure('unavailable', 'another copperhead run is in progress for this repo; retry shortly'));
      }
      // The report above was computed before the lock was held, so another run
      // may have rewritten the tree in between. Re-verify now that nothing else
      // can move, rather than asking the loop to fix drift that is already gone.
      let fresh;
      try {
        fresh = await syncVerify(repoRoot);
      } catch (err) {
        locks.release(repoRoot);
        return toMcp(failure('exception', (err as Error).message));
      }
      if (fresh.violations.length || !fresh.resolvable.length) {
        locks.release(repoRoot);
        return toMcp(
          seal({
            ok: !fresh.violations.length,
            summary: fresh.violations.length
              ? `${fresh.violations.length} requirement violation(s) found; these are never auto-resolved.`
              : 'design state is consistent; nothing to resolve',
            viewHint: 'diagnostic',
            data: fresh,
          }),
        );
      }
      const progressToken = extra?._meta?.progressToken;
      const sink: ProgressSink = (update): void => {
        if (progressToken === undefined) return;
        void extra
          ?.sendNotification({
            method: 'notifications/progress',
            params: { progressToken, progress: update.progress, message: update.message },
          })
          .catch(() => {
            // A host that stopped listening must not fail the run.
          });
      };
      try {
        const res = await syncResolve(
          repoRoot,
          fresh,
          resolved.model,
          (s) => {
            note(s);
          },
          {
            renderer: mcpRenderer(sink),
            meta: {
              command: 'sync',
              modelSource: resolved.source,
              version: COPPERHEAD_VERSION,
              kicadCliVersion: kicad.version,
            },
          },
        );
        return toMcp(
          seal({
            ok: res.ok,
            summary: res.ok ? 'drift resolved and verified' : `resolve did not land: ${res.run.summary}`,
            viewHint: 'mutation',
            data: {
              resolved: res.ok,
              report: fresh,
              commit: res.run.commit,
              filesTouched: res.run.filesTouched,
              transcriptDir: res.run.transcriptDir,
              exitPath: res.run.exitPath,
            },
          }),
        );
      } catch (err) {
        return toMcp(failure('exception', (err as Error).message));
      } finally {
        locks.release(repoRoot);
      }
    },
  );

  return server;
}

/** Start the server on stdio and serve until the host closes the transport. */
export async function startMcpServer(opts: ServerOptions): Promise<void> {
  if (!existsSync(opts.repoRoot)) {
    throw new Error(`repo not found: ${opts.repoRoot}`);
  }
  const server = createMcpServer(opts);
  note(`copperhead mcp ${COPPERHEAD_VERSION} (${COPPERHEAD_RUN_PROTOCOL})`);
  note(`repo: ${opts.repoRoot}`);
  await server.connect(new StdioServerTransport());
}
