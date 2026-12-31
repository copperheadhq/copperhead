# Integrations

Host-side configuration for the `copperhead mcp` server. The Claude Code plugin,
which bundles the server and the companion skill, lives in
[`plugins/copperhead/`](../plugins/copperhead/README.md). The full reference is
[MCP server and Claude](https://docs.copperhead.sh/reference/mcp/).

> **Stable under `copperhead-run/1`.** Tool names, input names and types, and the
> result envelope do not change within the protocol major. Additive changes (a new
> tool, a new optional input, a new result field) may appear in any release, and a
> tool whose inputs change bumps its `schemaVersion`.

## What the server exposes

Exactly six tools, and nothing finer:

| Tool | LLM | Mutates | Purpose |
| --- | --- | --- | --- |
| `copperhead_check` | no | no | ERC, DRC, doc drift, spec validation |
| `copperhead_sync` | no | no | report where docs, constraints, specs and the board disagree |
| `copperhead_doctor` | no | no | probe node, kicad-cli, git, openspec and the model credential |
| `copperhead_init` | no | yes, additively | scaffold docs memory, and install a `pre-commit` hook running `copperhead check` |
| `copperhead_do` | yes | yes | the full gated change pipeline |
| `copperhead_sync_resolve` | only when there is drift | yes | fix resolvable drift through the same pipeline; never touches a requirement violation |

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`) that match the table. `copperhead capabilities --json`
reports the same tools, schema versions and annotations under `mcp`.

There is deliberately no file-edit tool, no raw KiCad tool, and no way to drive a
single step of the loop. That is the point: a host agent integrating copperhead
cannot bypass spec-gating or verification-gating by any sequence of calls.

`copperhead_check`, `copperhead_sync`, `copperhead_init` and `copperhead_doctor`
need no credential. `copperhead_doctor` is also the one tool that does not require
`kicad-cli` to be present. It reports a missing one as a failed check, so a host can
diagnose its own setup rather than meeting an opaque error elsewhere.
`copperhead_do` and `copperhead_sync_resolve` return a typed `unavailable` error
naming the missing variable when no model can be resolved.

## Claude Code

Install the plugin, which bundles the server and the skill:

```text
/plugin marketplace add copperheadhq/copperhead
/plugin install copperhead@copperhead
```

To wire the server up by hand instead:

```jsonc
// .mcp.json in the project, or the equivalent under `claude mcp add`
{
  "mcpServers": {
    "copperhead": {
      "command": "copperhead",
      "args": ["mcp", "--repo", "/absolute/path/to/your/kicad/project"]
    }
  }
}
```

Then copy the companion skill, so the agent prefers these tools over its own file
tools:

```bash
cp -r plugins/copperhead/skills/copperhead ~/.claude/skills/
```

## Claude Desktop

Claude Desktop starts servers with a minimal `PATH`. Give it absolute paths to
`node` and copperhead's `dist/cli.js` (under `npm root -g`). Put the folders holding
`openspec` and `git` on `PATH`. Set `COPPERHEAD_KICAD_CLI` unless KiCad is in its
default macOS location. [MCP server and Claude](https://docs.copperhead.sh/reference/mcp/#claude-desktop)
has a complete `claude_desktop_config.json`.

There is no `.mcpb` bundle. Anthropic's directory no longer accepts them for local
servers, and a bundle launched from the GUI cannot see the `openspec` CLI that
`copperhead_do` needs.

## Any stdio MCP host

The server speaks MCP over stdio and takes no network transport:

```bash
copperhead mcp --repo /absolute/path/to/your/kicad/project
```

Without `--repo` it serves `CLAUDE_PROJECT_DIR` when the host sets it, else the
working directory. stdout carries JSON-RPC alone; every human-readable line goes to
stderr. A host that merges the two streams will corrupt the protocol.

A host's own settings dialog can pass a model and keys as `COPPERHEAD_HOST_MODEL`,
`COPPERHEAD_HOST_ANTHROPIC_API_KEY` and `COPPERHEAD_HOST_OPENAI_API_KEY`. A
non-empty value overrides the standard variable; an empty one leaves it alone. A
value that is only an unexpanded `${…}` placeholder counts as unset.

## Codex

Codex reads [`AGENTS.md`](../AGENTS.md) rather than Claude Code's skill format, so
there is no drop-in equivalent of the skill above. Until that gap closes, paste the
guidance from [the skill](../plugins/copperhead/skills/copperhead/SKILL.md) into the
project's `AGENTS.md`. The tool surface itself is host-agnostic and works from any
stdio MCP host.

## Listings

| Where | Status |
| --- | --- |
| Self-hosted Claude Code marketplace | live: `/plugin marketplace add copperheadhq/copperhead` |
| [MCP Registry](https://registry.modelcontextprotocol.io/) | `io.github.copperheadhq/copperhead`, published by the release workflow |
| Anthropic's plugin directory | ready to submit; a plugin with a local MCP server needs a Verified organization |

The stabilization criteria from `add-mcp-server` are met:

- The run-protocol handshake exists, and the server reports its surface through it.
- The tool input schemas carry explicit versions and are frozen by a snapshot test
  (`test/fixtures/mcp/surface.json`).
- The schemas went unchanged from v0.11.0 through v0.15.x.

Tracking issue: [#40](https://github.com/copperheadhq/copperhead/issues/40).
