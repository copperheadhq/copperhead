# stabilize-mcp-distribution: Proposal

## Why

`copperhead mcp` has served the gated pipeline since v0.11.0, but it still ships as an experimental `0.` surface with no listing anywhere. Hosts therefore keep reaching KiCad repos through raw file-edit servers, and the gated pipeline never reaches the people it is for (roadmap Phase 3, item 1). The stabilization gate in `add-mcp-server` is now nearly met:

- The run-protocol handshake (`add-run-protocol-handshake`, #367) exists.
- The five tool input schemas have not changed since v0.11.0, which is four quiet minors (0.12–0.15).

What is left is the work that lets Claude users install the server. Anthropic's directory, the official MCP Registry, and Claude Code's plugin system each have concrete requirements the server does not meet today:

- **Tool annotations.** Every tool needs a `title` and the applicable `readOnlyHint` / `destructiveHint`.
- **Separate read and write tools.** `copperhead_sync` both reads and, with `resolve: true`, writes. The directory rejects a single tool that does both.
- **Descriptions that state facts.** Descriptions must say what a tool does rather than telling the model how to behave. Today's `copperhead_do` description ("This is the only way to change the project") and the server `instructions` would be flagged.
- **No variable but `${CLAUDE_PLUGIN_ROOT}` in a plugin's server command.** The server has to find the user's project and credentials from its environment.
- **Packaging.** Anthropic's directory no longer accepts MCPB bundles for local servers; a local server has to ship inside a plugin. The npm package needs an `mcpName` and a `server.json` for the MCP Registry. The directory needs a public privacy policy.

## What Changes

- **Stable surface, reported through the handshake.**
  - The experimental marker comes off.
  - The MCP surface is declared stable under `copperhead-run/1`. The server's `serverInfo.version` becomes the copperhead package version, and the local `MCP_PROTOCOL_VERSION = '0.1.0'` constant is removed.
  - `copperhead capabilities --json` gains an additive `mcp` block that lists each tool's name, schema version and annotations. One surface table feeds both the server registrations and this block, so the two cannot drift.
  - A written stability contract says which changes are additive and which need a new protocol major.
- **BREAKING (MCP only): `copperhead_sync` is split.**
  - `copperhead_sync` becomes verify-only and read-only (schema version 2).
  - A new `copperhead_sync_resolve` runs the resolve phase.
  - A call that still passes `resolve` gets a `validation` error naming `copperhead_sync_resolve`. It is never silently downgraded to verify-only.
  - This is the last shape change before the stability promise, made while the surface still declares `0.`.
- **Tool annotations on all six tools**, matching the facts. `check` and `doctor` are read-only. `init` writes but is not destructive (it never overwrites hand-edited docs or a user's own hook). `do` and `sync_resolve` are destructive and open-world, because they reach the model provider.
- **Factual descriptions.** Tool descriptions and server instructions describe behavior and guarantees. Advice on when to prefer these tools stays in the companion skill.
- **Host-friendly startup for `copperhead mcp`:**
  - With no `--repo`, the repo comes from `CLAUDE_PROJECT_DIR` when the host sets it, then from cwd.
  - Values a host's configuration dialog supplies arrive as `COPPERHEAD_HOST_MODEL`, `COPPERHEAD_HOST_ANTHROPIC_API_KEY` and `COPPERHEAD_HOST_OPENAI_API_KEY`. When non-empty, they take precedence over the standard variables; an empty value leaves the standard variables alone.
  - An environment value that is an unexpanded `${…}` placeholder is treated as unset.
- **Claude Code plugin and marketplace.**
  - A `plugins/copperhead/` plugin bundles the server (pinned `npx -y copperhead@<exact version> mcp`), the companion skill, a `userConfig` prompt for model and keys, and a README that discloses everything the plugin runs, sends and fetches.
  - A root `.claude-plugin/marketplace.json` makes the repo installable today with `/plugin marketplace add copperheadhq/copperhead`.
  - The plugin is laid out to pass the directory's pre-submission checklist.
- **Official MCP Registry.**
  - Add `mcpName: io.github.copperheadhq/copperhead` to `package.json`, and a `server.json` describing the npm package, its `mcp` argument and its environment variables.
  - The release workflow publishes `server.json` with GitHub OIDC after `npm publish`.
- **One version everywhere.** `npm version` rewrites the plugin and `server.json` versions and the `npx` pin, and a test fails when they disagree with `package.json`.
- **Privacy policy and docs.** A privacy policy page on docs.copperhead.sh, an MCP and Claude reference page, and the README and integrations docs updated from "experimental" to the stable surface and its install paths.

## Non-goals

- **An MCPB (`.mcpb`) bundle for Claude Desktop.**
  - The directory no longer accepts them.
  - A GUI-launched bundle does not see a terminal's PATH, so `openspec`, which `copperhead_do` needs, is not found.
  - The saved-login providers cannot be bundled.
  - Claude Desktop users can still configure the npm package by hand; the integrations README documents this.
- **Submitting to Anthropic's directory.** A plugin that contains a local MCP server is accepted only from a Verified organization. Verification is a maintainer action (paid plan, proven domain) outside the repo. This change makes the plugin ready to submit; the submission itself is a release step.
- **A plugin lockfile.** The lockfile form, which hashes every transitive dependency, can only be generated after `npm publish`. It is a follow-up. Without it the directory shows a warning, which does not block submission.
- **Any change to the CLI's behavior** beyond `mcp` startup and the additive `capabilities` block.

## Capabilities

### New Capabilities

- `claude-distribution`: how copperhead is packaged for Claude and MCP hosts. Covers the Claude Code plugin and its marketplace, the MCP Registry `server.json`, version agreement across every distribution file, and the privacy and disclosure documents a listing needs.

### Modified Capabilities

- `mcp-server`: the experimental requirement is replaced by the stability contract. The surface is reported through `copperhead-run/1`. Every tool carries annotations and factual descriptions. `copperhead_sync` is split into a read-only verify tool and `copperhead_sync_resolve`. Startup resolves the repo and host-supplied credentials from the environment.
- `cli-surface`: the `mcp` command is no longer marked experimental and its repo default gains `CLAUDE_PROJECT_DIR`.
- `run-protocol-handshake`: the capability report gains an additive `mcp` block.

## Impact

- **Code**:
  - New `src/mcp/surface.ts`: the tool table, with no SDK import, so `capabilities` stays fast.
  - `src/mcp/server.ts`: annotations, descriptions, the sync split, and the version from the handshake.
  - New `src/mcp/host-env.ts`: placeholder scrubbing and `COPPERHEAD_HOST_*` precedence.
  - `src/cli.ts`: repo default, help text.
  - `src/commands/capabilities.ts`: the `mcp` block.
  - New `scripts/sync-release-versions.mjs`, and a `version` lifecycle script.
- **New files**:
  - `plugins/copperhead/` (`.claude-plugin/plugin.json`, `.mcp.json`, `skills/copperhead/SKILL.md`, `README.md`)
  - `.claude-plugin/marketplace.json`
  - `server.json`
  - `docs/src/content/docs/privacy.md`
  - `docs/src/content/docs/reference/mcp.md`
- **Moved**: `integrations/claude-code/copperhead/SKILL.md` moves to `plugins/copperhead/skills/copperhead/SKILL.md`. A symlink would be blocked inside a plugin folder, so the plugin's copy is the single source.
- **CI/release**: `release.yml` gains an MCP Registry job (pinned, cosign-verified `mcp-publisher`, GitHub OIDC, wait-for-npm).
- **Dependencies**: none added at runtime.
- **Depends on**: `add-run-protocol-handshake` (#367), which must land first.
- **Conflicts**: open PRs #433 (MCP golden fixtures) and #282 (lock atomicity) touch `src/mcp/server.ts`. #433's tool-list fixture will need regenerating for six tools.
- **Hosts**:
  - A host that called `copperhead_sync` with `resolve: true` must call `copperhead_sync_resolve` instead.
  - A host that read `serverInfo.version` as a `0.x` protocol version now sees the package version and should read `copperhead-run/1` from the server instructions or from `capabilities`.
