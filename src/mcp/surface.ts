/**
 * The MCP surface as data: one entry per tool, read by the server to register
 * the tools and by `copperhead capabilities` to report them (design D1).
 *
 * This module deliberately imports neither the MCP SDK nor zod. `capabilities`
 * is a cheap, repo-free command, and the input schemas — which need zod — stay
 * beside their handlers in server.ts. A test asserts the import boundary.
 *
 * Stability contract (copperhead-run/1): a tool name, an input's name and type,
 * and the result envelope fields are never removed or retyped within a protocol
 * major. Additive changes keep the major; a tool whose inputs change bumps its
 * `schemaVersion`. The surface snapshot test enforces both.
 */
import { COPPERHEAD_RUN_PROTOCOL } from '../protocol.js';

export { COPPERHEAD_RUN_PROTOCOL };

/** MCP ToolAnnotations, spelled as the spec spells them. */
export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface SurfaceTool {
  name: string;
  title: string;
  description: string;
  /** Bumped whenever the tool's input schema changes shape. */
  schemaVersion: number;
  annotations: ToolAnnotations;
  /** Whether a call can need a model credential (it may still finish without one). */
  needsModel: boolean;
}

const tool = (
  name: string,
  title: string,
  description: string,
  schemaVersion: number,
  effects: Omit<ToolAnnotations, 'title'>,
  needsModel: boolean,
): SurfaceTool => ({ name, title, description, schemaVersion, annotations: { title, ...effects }, needsModel });

/** Reads the project or the machine; writes nothing; calls nothing remote. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Rewrites existing project files, commits, and calls the model provider. */
const GATED_MUTATION = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export const SURFACE: readonly SurfaceTool[] = [
  tool(
    'copperhead_check',
    'Verify the KiCad project',
    'Runs ERC, DRC, documentation-drift and OpenSpec validation on the KiCad project and returns the report. ' +
      'It only reads the project: it changes no file and makes no model or network call. Requires kicad-cli.',
    1,
    READ_ONLY,
    false,
  ),
  tool(
    'copperhead_doctor',
    'Check that this machine can run copperhead',
    'Reports whether this machine can run copperhead: Node.js, kicad-cli, git, the openspec CLI, and whether a ' +
      'model credential resolves. It only reads the environment: it changes no file and makes no model or network ' +
      'call. It works without kicad-cli and reports a missing one as a failed check.',
    1,
    READ_ONLY,
    false,
  ),
  tool(
    'copperhead_init',
    'Scaffold design docs from the schematic',
    "Generates the docs/ design-memory scaffold from the project's existing schematic, adds .env and run logs to " +
      '.gitignore, and installs a git pre-commit hook that runs copperhead check. Idempotent. It does not overwrite ' +
      'docs edited by hand or a pre-commit hook it did not write. Requires kicad-cli; makes no model or network call.',
    1,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    false,
  ),
  tool(
    'copperhead_do',
    'Make a verified change to the project',
    "Carries out a natural-language change request on the KiCad project through copperhead's gated pipeline: it " +
      'writes and validates an OpenSpec proposal, edits the schematic or board, verifies with ERC (and DRC when the ' +
      'board changed), repairs, and commits. If verification still fails after the repair budget, it restores the ' +
      'working tree to its pre-run state and reports rolled_back. It refuses to start on a dirty working tree. Sends ' +
      'design content to the configured model provider. Long-running, with progress notifications. Requires ' +
      'kicad-cli, git, the openspec CLI and a model credential.',
    1,
    GATED_MUTATION,
    true,
  ),
  tool(
    'copperhead_sync',
    'Report design-state inconsistencies',
    'Checks the docs, the constraint registry, the OpenSpec specs and the KiCad files against each other and ' +
      'returns every inconsistency, separating resolvable drift from requirement violations. It only reads the ' +
      'project: it changes no file and makes no model or network call. Requires kicad-cli. To fix the drift it ' +
      'reports, see copperhead_sync_resolve.',
    2,
    READ_ONLY,
    false,
  ),
  tool(
    'copperhead_sync_resolve',
    'Fix resolvable design-state drift',
    'Runs the same consistency check as copperhead_sync, then fixes the resolvable drift through the gated ' +
      'pipeline copperhead_do uses, and commits. Requirement violations are reported and left unchanged; while any ' +
      'exist, no fix runs. It makes no model call when there is nothing to resolve. Otherwise it sends design ' +
      'content to the configured model provider. Requires kicad-cli, git, the openspec CLI and a model credential.',
    1,
    GATED_MUTATION,
    true,
  ),
];

export type PipelineToolName =
  | 'copperhead_check'
  | 'copperhead_do'
  | 'copperhead_sync'
  | 'copperhead_sync_resolve'
  | 'copperhead_init'
  | 'copperhead_doctor';

/** The entire surface. Anything not on this list is not reachable over MCP. */
export const PIPELINE_TOOL_NAMES = SURFACE.map((t) => t.name) as readonly PipelineToolName[];

/** Per-tool input schema versions, separate from the protocol major. */
export const TOOL_SCHEMA_VERSIONS = Object.fromEntries(SURFACE.map((t) => [t.name, t.schemaVersion])) as Record<
  PipelineToolName,
  number
>;

export function surfaceTool(name: PipelineToolName): SurfaceTool {
  const t = SURFACE.find((s) => s.name === name);
  if (!t) throw new Error(`unknown MCP tool ${name}`);
  return t;
}

/**
 * The server's instructions: what the surface is and what each group of tools
 * does, stated as facts (design D6). Advice on when a host should prefer these
 * tools belongs in the companion skill, not here.
 */
export const SERVER_INSTRUCTIONS =
  `copperhead speaks ${COPPERHEAD_RUN_PROTOCOL}. copperhead_check, copperhead_sync and copperhead_doctor read the ` +
  'project or the machine and change nothing. copperhead_init writes the docs/ scaffold additively. copperhead_do ' +
  'and copperhead_sync_resolve change the KiCad project through a pipeline that gates edits on a validated ' +
  'OpenSpec proposal, verifies them with ERC and DRC, and restores the pre-run state when verification fails. ' +
  'Every result is a JSON envelope: ok, summary, and optionally data, detail, viewHint and error {kind, message}, ' +
  'where kind is unavailable, validation, refusal or exception.';

/** The block `copperhead capabilities --json` reports under `mcp`. */
export interface McpCapabilityBlock {
  protocol: string;
  tools: { name: string; schemaVersion: number; annotations: ToolAnnotations; needsModel: boolean }[];
}

export function mcpCapabilityBlock(): McpCapabilityBlock {
  return {
    protocol: COPPERHEAD_RUN_PROTOCOL,
    tools: SURFACE.map(({ name, schemaVersion, annotations, needsModel }) => ({
      name,
      schemaVersion,
      annotations: { ...annotations },
      needsModel,
    })),
  };
}
