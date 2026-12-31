# stabilize-mcp-distribution: Design

## Context

`src/mcp/server.ts` registers five tools inline. Each tool's schema version lives in `TOOL_SCHEMA_VERSIONS`, and the surface version is a local `MCP_PROTOCOL_VERSION = '0.1.0'`. `add-run-protocol-handshake` adds `copperhead capabilities --json` with `protocol: "copperhead-run/1"` and a rule that additive fields keep the major. The tool input schemas have not changed since v0.11.0. The only edit to `server.ts` since then (#584, in 0.15.1) changed a summary string.

Requirements found in Anthropic's and the MCP Registry's own documentation, read 2026-12-30:

| Source | Requirement that shapes this design |
| --- | --- |
| Connector review criteria | `title` plus `readOnlyHint`/`destructiveHint` on every tool; read and write split into separate tools; no description that "interferes with Claude calling other tools"; names ≤ 64 characters |
| Directory publish page | the directory no longer accepts local servers as MCPB; a local server must ship inside a plugin; a plugin with a local MCP server is accepted only from a Verified organization |
| Plugin pre-submission checklist | a server command may use no variable other than `${CLAUDE_PLUGIN_ROOT}` (any other variable blocks submission); an `npx` package pinned to an exact version is allowed but always held for review; credentials only through `sensitive` `userConfig`; files under 256 KiB, text only, no symlinks; README of at least 40 words that discloses everything the plugin runs, sends or fetches; `license` field or file |
| Plugin manifest reference | `CLAUDE_PROJECT_DIR` is exported to MCP stdio server processes; `${user_config.KEY}` substitutes into a server's `env` |
| Claude Code MCP docs | an unset `${VAR}` reference is passed through as literal text |
| MCP Registry | `server.json` (schema 2025-12-11); `mcpName` in `package.json` must equal the server name; an `io.github.<org>/*` namespace needs GitHub OIDC from Actions or an org-owner PAT, because device-flow login cannot claim an org namespace |

## Goals / Non-Goals

**Goals:**

- Give the server and the handshake one definition of the surface, so the two can never disagree.
- Pass every automated directory check that a repo can control.
- Have exactly one step in a release that carries the version into every distribution file.

**Non-Goals:**

- Any change to how the pipeline behind a tool behaves. Every tool still calls the same command entry points.
- A remote (HTTP) transport. Copperhead edits local files with local binaries, and a hosted server would be a different product.

## Decisions

- **D1: One surface table, two consumers.**
  - What: a new `src/mcp/surface.ts` holds, for each tool, its name, title, description, `schemaVersion`, annotations and whether it needs a model. The input schemas stay in `server.ts`, beside their handlers.
  - Who reads it:
    - `server.ts` registers from the table.
    - `capabilities` builds its `mcp` block from the table.
    - A snapshot test freezes each tool's input-schema JSON together with its `schemaVersion`.
  - Why no SDK import: `surface.ts` deliberately imports neither the MCP SDK nor zod. That keeps `capabilities` and the pre-commit `check` path free of the ~150 ms SDK load that `cli.ts` already defers.
  - Alternative rejected: have `capabilities` start an in-memory server and call `tools/list`. Exact, but it pulls the SDK into a command that promises to be cheap and repo-free.
- **D2: The package version goes in `serverInfo.version`; the protocol goes in instructions and `_meta`.**
  - MCP defines `serverInfo.version` as the implementation's version. The old design overloaded it as a surface version so that a `0.` major was visible, and once the surface is stable that is a false answer.
  - The protocol identifier travels three ways: in the server instructions, as `_meta.protocol` on each tool beside `_meta.schemaVersion` (unchanged key), and in `capabilities.mcp`.
  - Alternative rejected: a separate `copperhead-mcp/1` major. It would make two version lines to keep in step. The handshake already defines how majors move, and `add-mcp-server` D8 named it as the place the surface reports.
- **D3: Split `copperhead_sync` rather than keep `resolve`.**
  - The directory rejects one tool that both reads and writes, and annotations are per tool, so `copperhead_sync` with `resolve` cannot honestly be `readOnlyHint: true`.
  - The split: `copperhead_sync` keeps its name and becomes verify-only (`schemaVersion` 2). `copperhead_sync_resolve` takes the resolve phase unchanged, including the re-verify under the lock.
  - Old callers: a call that still passes `resolve` gets a `validation` error naming the new tool. Dropping the key would silently turn "fix my drift" into "report my drift" while returning ok. The server registers `copperhead_sync` with a loose empty-object schema, which keeps unknown keys, and the handler refuses any it finds. zod's default object would strip them, and a strict schema's failure would surface as the SDK's generic validation text, outside copperhead's envelope.
  - Alternative rejected: keep `resolve` as a deprecated alias for a minor. That would leave `copperhead_sync` a mixed read/write tool through the whole window in which a listing is reviewed.
- **D4: The quiet-minor criterion counts as met.**
  - What `add-mcp-server`'s third criterion guards against is a surface that is still churning. 0.12–0.15 shipped four minors with no input change. Waiting one more minor after the split would prove nothing about the split that the snapshot test does not already pin.
  - This change makes the split at the moment the stability promise starts, while the surface still declares `0.`, because that is the one point where breaking is free.
  - Alternative rejected: ship 0.16 with the split still marked experimental and declare stability in 0.17. It is honest too, but it holds the listing for a release cycle and buys no information. A maintainer who prefers it changes only D4 and task 7.4.
- **D5: Annotations follow effects, not intent.**

  | Tool | read-only | destructive | idempotent | open-world | Why |
  | --- | --- | --- | --- | --- | --- |
  | `copperhead_check` | true | — | true | false | ERC/DRC/drift on local files |
  | `copperhead_sync` | true | — | true | false | verify phase only |
  | `copperhead_doctor` | true | — | true | false | local probes |
  | `copperhead_init` | false | false | true | false | creates files; refuses to overwrite hand-edited docs or a user's own hook |
  | `copperhead_do` | false | true | false | true | rewrites KiCad files and commits; calls the model provider |
  | `copperhead_sync_resolve` | false | true | false | true | same loop as `do` |

  `destructiveHint` is honest for `do` even though failures roll back: a successful run rewrites existing files and creates a commit.
- **D6: Descriptions state facts; the skill carries advice.**
  - The review rule is aimed at descriptions that steer the model away from other tools. Statements such as "only way to change the project", "call this first" and "instead of editing … directly" move into the companion skill, which exists to give that advice to the hosts that load it.
  - What stays in the descriptions is what a reviewer and a model both need: what the tool changes, what it calls, what it needs, how long it runs.
  - A test greps the descriptions for directive phrasing, so this cannot creep back.
- **D7: The project and credentials arrive through the environment.**
  - Project: the checklist blocks any variable but `${CLAUDE_PLUGIN_ROOT}` in a server command, so `--repo ${CLAUDE_PROJECT_DIR}` cannot go in the plugin. `copperhead mcp` reads `CLAUDE_PROJECT_DIR` itself when `--repo` is absent. That is one host-specific name, honored only as a default and only by `mcp`.
  - Credentials:
    - Plugin `userConfig` values map to `COPPERHEAD_HOST_*` rather than to `ANTHROPIC_API_KEY` itself. An empty option would otherwise set `ANTHROPIC_API_KEY=""` and hide the key the user already exported.
    - `normalizeHostEnv` runs once at `mcp` startup, before any config load. It deletes unexpanded `${…}` placeholders, which Claude Code passes through literally when a variable is unset. It then promotes non-empty `COPPERHEAD_HOST_*` values over the standard names and deletes the host copies.
    - Redaction is unaffected: the promoted names already end in `_KEY`, and the envelope redacts those values.
  - Alternative rejected: map `userConfig` straight to the standard names. It is simpler, but it silently breaks shell-exported keys whenever an option is left empty.
- **D8: The plugin runs a pinned `npx` package, with no bundled code and no lockfile yet.**
  - What the checklist leaves: plugin code must be readable, non-minified files under 256 KiB, with at most 512 files and no `node_modules`. That rules out shipping copperhead's code inside the plugin. What remains is `npx -y copperhead@<exact>`, which every submission holds for a reviewer anyway.
  - The lockfile form would hash every transitive dependency, but it can only be generated after the npm version exists, because its `resolved`/`integrity` must come from the published tarball. Until a post-publish job is built for it, the directory shows a warning, which does not block.
  - Layout: `plugins/copperhead/` sits at the repo root. The marketplace's relative `source` resolves from the repo root, and the directory submits one plugin folder at a time.
  - The skill moves into the plugin as its single copy, because symlinks are blocked inside a plugin folder. `integrations/README.md` points manual installs at the new path.
- **D9: One script carries the version.**
  - `scripts/sync-release-versions.mjs` rewrites `plugin.json`, the `npx` pin and both versions in `server.json` (the marketplace entry carries no version, so `plugin.json` is the only plugin version) from `package.json`. It runs as the `version` lifecycle script, so `npm version` stages those files alongside `package.json`.
  - A test (`test/distribution.test.ts`) fails on any disagreement, which catches a hand edit of `package.json` that skipped `npm version`.
- **D10: The registry publishes from CI, after npm.**
  - The job: a `mcp-registry` job in `release.yml`, `needs: publish`, with `id-token: write`. It downloads `mcp-publisher` v1.8.61, verifies the Sigstore bundle with cosign against the registry's release workflow identity, then runs `wait-for-npm server.json`, `login github-oidc` and `publish`.
  - OIDC is the only non-interactive way to claim `io.github.copperheadhq/*` without storing an org-owner PAT.
  - Alternative rejected: DNS-based auth for `sh.copperhead/*`. It reads better, but it puts a signing key in CI secrets and a TXT record in the domain's DNS.
- **D11: No MCPB.** See proposal Non-goals. The integrations README documents a hand-written Claude Desktop config for users who want one, including the PATH caveat for `openspec` and `kicad-cli`.

## Risks / Trade-offs

- [Hosts that called `copperhead_sync` with `resolve: true` break] → They get a `validation` error that names the replacement, not a silent downgrade. The surface was declared unstable, and the CHANGELOG and README call out the move.
- [`npx` resolves dependency ranges at install time, so two users can run different transitive versions] → Accepted until the lockfile follow-up. copperhead's own version is exact, and npm provenance covers that package.
- [The bump PR merges before the tag publishes, so a marketplace install in that window points `npx` at a version that does not exist yet] → The release runbook tags immediately after merge. The window is the release job's runtime, and the plugin README says to retry after a release.
- [The directory still refuses the plugin until the org is Verified] → Out of the repo's hands. The self-hosted marketplace works for anyone the day this ships.
- [`CLAUDE_PROJECT_DIR` names the opened folder, which may not be the KiCad project root in a monorepo] → Same behavior as cwd today. `copperhead_doctor` and `copperhead_check` report a missing project clearly, and `--repo` in a hand-written config still overrides.
- [The privacy policy is a statement about behavior that can drift] → The distribution test pins the facts it asserts that code can check: no telemetry endpoint and no network client outside the provider modules.
- [Open PRs #433 and #282 edit `server.ts`] → Whichever lands second rebases. #433's tool-list fixture is regenerated for six tools.

## Migration Plan

1. Land `add-run-protocol-handshake` (#367, rebased on main as `feat/run-protocol-handshake`).
2. Land this change. Release 0.16.0 with `npm version minor`, which carries every distribution version, then tag.
3. The release workflow publishes npm and then the MCP Registry entry. The self-hosted marketplace is live from the merge.
4. Maintainer: request Verified status in the developer portal, then submit `plugins/copperhead` as a Plugin bundle, with the privacy URL, support URL and example prompts from the plugin README.
5. Archive order: `add-mcp-server`, then `add-run-protocol-handshake`, then this change. This change's MODIFIED deltas target capabilities those changes create.

Rollback: revert the merge. Hosts on 0.15.x keep working, because the plugin pins an exact version. A bad registry entry is superseded by publishing the next version; the registry has no delete.

## Open Questions

- Whether Claude Code substitutes an empty string or the literal placeholder for an optional `userConfig` value the user left empty. Both are handled (D7), so the answer changes no code. It decides only which scenario a manual test exercises.
