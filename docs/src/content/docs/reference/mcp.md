---
title: MCP server and Claude
description: Use copperhead from Claude Code and other MCP hosts. Install, tools, annotations, the copperhead-run/1 stability contract, and host configuration.
sidebar:
  order: 3
---

`copperhead mcp` serves copperhead's gated pipeline to any MCP host over stdio. A host agent such as Claude Code changes and verifies a KiCad project by calling six outcome-level tools. It never edits the `.kicad_sch` and `.kicad_pcb` files itself.

The server has no file-edit tool, no raw KiCad tool, and no tool that drives a single step of the loop. Whatever sequence of calls a host makes, it cannot skip the spec gate or the ERC/DRC verification. Every mutating tool runs the same loop as `copperhead do`.

## Install

### Claude Code plugin

The plugin bundles the server and a skill that tells Claude when to use it:

```text
/plugin marketplace add copperheadhq/copperhead
/plugin install copperhead@copperhead
```

Open your KiCad project's folder in Claude Code. The server works on that folder, which Claude Code passes to it as `CLAUDE_PROJECT_DIR`. When you enable the plugin, it asks for three optional settings:

- **Model.** `claude`, `gpt-5`, `claude-code` (your Claude Code login), `codex`, `cursor`, or a provider model id.
- **Anthropic API key** and **OpenAI API key.** Both are stored in Claude Code's credential store.

Leave all three empty if you already export `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in your shell. Only `copperhead_do` and `copperhead_sync_resolve` use a model.

The plugin runs `npx -y copperhead@<version> mcp`, pinned to the exact version of the plugin release. See the plugin's [README](https://github.com/copperheadhq/copperhead/blob/main/plugins/copperhead/README.md) for everything it runs, sends, fetches and writes.

### Any MCP host

```jsonc
// .mcp.json, or your host's equivalent
{
  "mcpServers": {
    "copperhead": {
      "command": "copperhead",
      "args": ["mcp", "--repo", "/absolute/path/to/your/kicad/project"]
    }
  }
}
```

Use `"command": "npx", "args": ["-y", "copperhead@<version>", "mcp", "--repo", "…"]` if copperhead is not installed globally. The server is also listed in the [MCP Registry](https://registry.modelcontextprotocol.io/) as `io.github.copperheadhq/copperhead`.

### Claude Desktop

Claude Desktop starts MCP servers with a minimal `PATH`. Give it absolute paths, and put on `PATH` the folders holding `node`, `openspec` and `git`:

```jsonc
// claude_desktop_config.json
{
  "mcpServers": {
    "copperhead": {
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/copperhead/dist/cli.js", "mcp", "--repo", "/Users/you/boards/my-board"],
      "env": {
        "PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
        "ANTHROPIC_API_KEY": "sk-ant-…"
      }
    }
  }
}
```

`npm root -g` prints where the global `node_modules` folder is. On macOS copperhead finds `kicad-cli` inside `/Applications/KiCad/KiCad.app` on its own. Elsewhere, set `COPPERHEAD_KICAD_CLI`. There is no one-click `.mcpb` bundle: `copperhead_do` needs the OpenSpec CLI from your own install.

## Tools

| Tool | Does | Changes files | Model | Annotations |
| --- | --- | --- | --- | --- |
| `copperhead_check` | ERC, DRC, doc drift, spec validation | no | no | read-only, idempotent, closed-world |
| `copperhead_sync` | reports where docs, constraints, specs and the board disagree | no | no | read-only, idempotent, closed-world |
| `copperhead_doctor` | reports node, kicad-cli, git, openspec and the model credential | no | no | read-only, idempotent, closed-world |
| `copperhead_init` | writes the `docs/` scaffold and a `pre-commit` hook | yes, additively | no | not read-only, not destructive, idempotent |
| `copperhead_do` | makes a requested change through the gated pipeline, and commits | yes | yes | destructive, open-world |
| `copperhead_sync_resolve` | fixes resolvable drift through the same pipeline, and commits | yes | only when there is drift | destructive, open-world |

`copperhead_init` never overwrites docs edited by hand or a pre-commit hook it did not write. `copperhead_do` and `copperhead_sync_resolve` refuse to start on a dirty working tree. When verification cannot be satisfied, they restore the tree to its pre-run state and report `rolled_back`. `copperhead_sync_resolve` never changes a requirement violation: while one exists, it reports it and runs nothing.

Every result is a JSON envelope:

```json
{ "ok": true, "summary": "…", "data": {}, "error": { "kind": "unavailable", "message": "…" } }
```

`error.kind` is `unavailable`, `validation`, `refusal` or `exception`. `copperhead_do` reports its outcome in `data.status`: `committed`, `rolled_back`, `refused` or `dry_run`.

## The stability contract

The surface is versioned by the run protocol, `copperhead-run/1`:

- The server's instructions name it.
- Each tool's `_meta` carries `protocol` and a per-tool `schemaVersion`.
- `copperhead capabilities --json` reports the same tools, schema versions and annotations under `mcp`, without starting a server.
- `serverInfo.version` is the copperhead package version.

Within `copperhead-run/1`:

- No tool is removed or renamed.
- No input is removed, renamed, retyped, or made required, and no tool gains a required input.
- The envelope fields above stay as they are.
- New tools, new optional inputs and new result fields may appear. A tool whose inputs change bumps its `schemaVersion`.

A breaking change means `copperhead-run/2`.

### Moving from 0.15 and earlier

Before 0.16 the surface was experimental, and `copperhead_sync` both reported and, with `resolve: true`, fixed drift. Those are now two tools:

- `copperhead_sync` only reports.
- `copperhead_sync_resolve` fixes.

A call that still passes `resolve` gets a `validation` error naming `copperhead_sync_resolve`; it is never run as a report-only call. A host that read `serverInfo.version` as a `0.x` protocol version should read `copperhead-run/1` from the instructions or from `copperhead capabilities`.

## Host configuration

`copperhead mcp` picks the project in this order:

1. `--repo`
2. `CLAUDE_PROJECT_DIR`, when the host sets it
3. the working directory

It reads model credentials from the usual variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `COPPERHEAD_MODEL`, and the others in [Configuration](/reference/configuration/)). A host's own settings dialog can pass them as `COPPERHEAD_HOST_MODEL`, `COPPERHEAD_HOST_ANTHROPIC_API_KEY` and `COPPERHEAD_HOST_OPENAI_API_KEY`. A non-empty one overrides the standard variable, and an empty one leaves it alone. An environment value that is only an unexpanded `${…}` placeholder counts as unset.

stdout carries JSON-RPC alone; every human-readable line goes to stderr. A host that merges the two streams corrupts the protocol.

## Privacy

Copperhead collects nothing and has no telemetry. Only `copperhead_do` and `copperhead_sync_resolve` send design content off your machine, and only to the model provider you chose. The one exception: with both an Anthropic and an OpenAI key set, a rate-limited run fails over to the other provider. See the [privacy policy](/privacy/).
