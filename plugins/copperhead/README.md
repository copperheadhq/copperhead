# Copperhead for Claude Code

![Copperhead](icon.png)

Copperhead lets Claude change and verify a real KiCad project without editing the
`.kicad_sch` and `.kicad_pcb` files directly. Every change goes through a pipeline:
it is gated on a validated OpenSpec proposal, verified with KiCad's own ERC (and DRC
when the board changed), repaired if needed, and committed. If it still fails, it is
rolled back to the state before the run. Checks run locally, with no model call.

This plugin adds the copperhead MCP server and a skill that teaches Claude when to
use it.

## Install

```text
/plugin marketplace add copperheadhq/copperhead
/plugin install copperhead@copperhead
```

Open your KiCad project's folder in Claude Code. The server works on that folder.

### What you need on your machine

- **Node.js 20 or later**, with `npx` (Claude Code already needs Node.js).
- **KiCad 8 or later**, so that `kicad-cli` is available. On macOS copperhead finds
  it inside `/Applications/KiCad/KiCad.app`. Elsewhere, put it on `PATH` or set
  `COPPERHEAD_KICAD_CLI`.
- **git**. `copperhead_do` and `copperhead_sync_resolve` need the project folder to
  be a git repository with no uncommitted changes, because they commit, and roll back
  to that state on failure.
- **The OpenSpec CLI** (`npm install -g @fission-ai/openspec`), for changes made with
  `copperhead_do` and `copperhead_sync_resolve`.
- **A model**, only for `copperhead_do` and `copperhead_sync_resolve`. Choose one
  when you enable the plugin. You can enter an Anthropic or OpenAI API key, or set
  the model to `claude-code` to use your Claude Code login. If you already exported
  `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in your shell, leave the options empty.

Ask Claude to run `copperhead_doctor` to see which of these are present.

## Tools

| Tool | What it does | Changes files | Calls a model |
| --- | --- | --- | --- |
| `copperhead_check` | ERC, DRC, doc drift and spec validation | no | no |
| `copperhead_sync` | reports where docs, constraints and the board disagree | no | no |
| `copperhead_doctor` | reports what copperhead needs and whether it is present | no | no |
| `copperhead_init` | writes the `docs/` scaffold and a `pre-commit` hook | yes, additively | no |
| `copperhead_do` | makes a requested change through the gated pipeline, and commits | yes | yes |
| `copperhead_sync_resolve` | fixes resolvable drift through the same pipeline, and commits | yes | yes |

## Example prompts

- "Run copperhead_check on this board and explain any ERC or DRC findings."
- "Rename the net `SDA` to `I2C_SDA` everywhere in the schematic, and keep the docs in step."
- "Move the status LED to a GPIO that is not a strapping pin, and show me the proposal before changing anything."
- "Check whether `docs/BOM.md` still matches the schematic, and fix any drift you find."
- "Set up copperhead's design docs for this project."

## What this plugin runs, sends, fetches and writes

**Runs.** `npx -y copperhead@<version> mcp`, pinned to one exact version of the
[`copperhead` npm package](https://www.npmjs.com/package/copperhead). Copperhead in
turn runs `kicad-cli`, `git` and `openspec` on your machine. With the `claude-code`,
`codex` or `cursor` model it runs that CLI too.

**Fetches.** The first launch of each version downloads the `copperhead` package and
its dependencies from the public npm registry (`registry.npmjs.org`). Nothing else
is downloaded.

**Sends.** Only `copperhead_do` and `copperhead_sync_resolve` send anything off your
machine. They send your request and the design content the pipeline works with
(schematic and board excerpts, docs, check results) to the model provider you
chose: Anthropic (`api.anthropic.com`), OpenAI (`api.openai.com`), an
OpenAI-compatible endpoint you configured, or the provider behind the
`claude-code`, `codex` or `cursor` CLI. If both an Anthropic and an OpenAI key are
set and the chosen one rate-limits a run, copperhead fails over to the other and
resends the conversation there; set only one key to prevent that. Each API key
goes only to its own provider.
`copperhead_check`, `copperhead_sync`, `copperhead_doctor` and `copperhead_init`
make no network call. Copperhead has no telemetry and no analytics.

**Writes.** Everything stays inside your project folder:

- `copperhead_do` and `copperhead_sync_resolve` change the KiCad files and docs, and
  create a git commit.
- `copperhead_init` writes `docs/` and `.gitignore` entries, and installs
  `.git/hooks/pre-commit`. It never overwrites docs you edited by hand or a hook it
  did not write.
- Each model run writes a transcript under `.copperhead/runs/`. API keys are
  redacted from it, and the folder is git-ignored.

**Credentials.** API keys you enter are kept in Claude Code's credential store and
passed to the server as environment variables. They are never written into a file
in your project and never appear in a tool result.

## Privacy, support and source

- Privacy policy: <https://docs.copperhead.sh/privacy/>
- Documentation: <https://docs.copperhead.sh/reference/mcp/>
- Issues and support: <https://github.com/copperheadhq/copperhead/issues>
- Source and license (Apache-2.0): <https://github.com/copperheadhq/copperhead>
