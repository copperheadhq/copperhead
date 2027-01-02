# Tasks: stabilize-mcp-distribution

Depends on `add-run-protocol-handshake` (#367), rebased onto main as `feat/run-protocol-handshake`.

## 1. Surface table and stability contract

- [x] 1.1 Add `src/mcp/surface.ts`: one entry per tool, giving name, title, description, `schemaVersion`, annotations and `needsModel`. It must import neither the MCP SDK nor zod. Verify with a test that imports it and asserts it pulls in neither `@modelcontextprotocol/sdk` nor `zod`.
- [x] 1.2 Add a surface snapshot test. It freezes each tool's input-schema JSON beside its `schemaVersion`, and fails, naming the tool, when a schema changes without a version bump, when an input is removed or renamed, or when an existing tool gains a required input. Regeneration (`UPDATE_MCP_SURFACE=1`) checks the committed snapshot first and cannot record a breaking change, and a missing snapshot fails. Verify by deliberately mutating one schema locally and seeing the named failure.

## 2. Server changes

- [x] 2.1 Register every tool from the surface table with `title` and `annotations` (D5), and with `_meta` carrying `schemaVersion` and `protocol: copperhead-run/1`. Verify with a tool-list test asserting the annotation table for all six tools and that every name is 64 characters or fewer.
- [x] 2.2 Rewrite the tool descriptions and server instructions as factual statements (D6). Verify with a test that scans them and finds none of "instead of", "only way", "do not use", "never edit", "call this first".
- [x] 2.3 Split sync. `copperhead_sync` becomes verify-only with a loose empty input schema whose unknown keys the handler refuses (`schemaVersion` 2), and a `resolve` argument returns a `validation` error naming `copperhead_sync_resolve`. Add `copperhead_sync_resolve`, carrying over the resolve path unchanged (violation refusal, nothing-to-resolve, lock, re-verify under the lock). Verify with tests for each spec scenario.
- [x] 2.4 Set `serverInfo.version` to the package version, remove `MCP_PROTOCOL_VERSION`, and replace the experimental startup notice with `copperhead mcp <version> (copperhead-run/1)` on stderr. Update the `0.` major assertions deliberately, so the test now asserts the package version and the protocol.
- [x] 2.5 Add `src/mcp/host-env.ts` with `normalizeHostEnv(env)`. It deletes values that are only an unexpanded `${…}` placeholder, and promotes non-empty `COPPERHEAD_HOST_MODEL` / `_ANTHROPIC_API_KEY` / `_OPENAI_API_KEY` over the standard names, then deletes the host copies. Call it once at `mcp` startup before any config load. Verify with unit tests for the three spec scenarios, plus a redaction test showing a promoted key never appears in a result.
- [x] 2.6 Repo resolution in `copperhead mcp`: `--repo`, then the global `--repo`, then an expanded non-empty `CLAUDE_PROJECT_DIR`, then cwd. Drop "EXPERIMENTAL" from the command description. Verify with unit tests for the three spec scenarios and a `--help` assertion.

## 3. Handshake

- [x] 3.1 Add the `mcp` block (`protocol`, `tools[]`: name, schemaVersion, annotations, needsModel) to `collectCapabilities`, built from the surface table. Verify that it appears in `capabilities --json` outside a repo with no credentials, and add a parity test that compares the block with an in-memory server's `tools/list`.

## 4. Claude Code plugin and marketplace

- [x] 4.1 Create `plugins/copperhead/`:
  - `.claude-plugin/plugin.json`: name, displayName, version, description, author, homepage, repository, license, keywords, documentationUrl, supportUrl, privacyPolicyUrl, and `userConfig` with `model`, plus `anthropic_api_key` and `openai_api_key` as optional and `sensitive`.
  - `.mcp.json`: `npx -y copperhead@<version> mcp`, with `env` mapping the options to `COPPERHEAD_HOST_*`.
  - `README.md`: disclosures, prerequisites, three or more example prompts, privacy link.
  - Verify with `claude plugin validate plugins/copperhead` where the CLI is available.
- [x] 4.2 Move the companion skill to `plugins/copperhead/skills/copperhead/SKILL.md`, carrying the tool-choice advice that D6 removed from the descriptions and covering `copperhead_sync_resolve`. Point `integrations/README.md` and the root README at the new path. Verify that a grep finds no remaining reference to `integrations/claude-code/copperhead`.
- [x] 4.3 Add `.claude-plugin/marketplace.json`: marketplace `copperhead`, `owner`, and plugin `copperhead` with source `./plugins/copperhead`. Verify with a distribution test against the spec scenario.
- [x] 4.4 Add `test/distribution.test.ts`, which checks the directory's static rules on the plugin folder: name pattern, required fields, README word count outside code fences, text-only files under 256 KiB, no symlinks, no `${…}` in the server `command`/`args`, key-bearing `env` only through `sensitive` options, no API-key-shaped values, and the README disclosures.

## 5. MCP Registry

- [x] 5.1 Add `mcpName: io.github.copperheadhq/copperhead` to `package.json`, and a root `server.json` (schema 2025-12-11) with title, a description of 100 characters or fewer, repository, websiteUrl, the npm package, stdio transport, the positional `mcp` argument, an optional named `--repo`, and the environment variables the server reads. Verify with a test that validates it against the schema vendored at `test/fixtures/mcp-registry/server.schema.json` using ajv, and checks `name == mcpName`.
- [x] 5.2 Add the `mcp-registry` job to `release.yml` after `publish`: `id-token: write`, `mcp-publisher` v1.8.61 verified with cosign, `wait-for-npm`, `login github-oidc`, `publish`. Verify with `actionlint` if installed, and by review against the registry's GitHub Actions guide.

## 6. One version everywhere

- [x] 6.1 Add `scripts/sync-release-versions.mjs` and a `version` lifecycle script that runs it and stages the files it rewrites. Verify by running `npm version 0.16.0 --no-git-tag-version` on a scratch copy and seeing every distribution file change.
- [x] 6.2 Have the distribution test fail on any version disagreement, naming the file and both versions.

## 7. Docs and spec

- [x] 7.1 Add the privacy policy at `docs/src/content/docs/privacy.md`, and an MCP and Claude reference page at `docs/src/content/docs/reference/mcp.md` covering install paths, tools, annotations, the stability contract and host configuration. Add both to the sidebar. Verify with `npm run docs:build`.
- [x] 7.2 Add a distribution-test check backing the privacy policy's code-checkable claims: no `fetch(`, `node:http`/`node:https` or provider-SDK construction outside the provider and probe modules on an allowlist.
- [x] 7.3 Update `README.md` and `integrations/README.md`:
  - experimental becomes stable
  - six tools
  - plugin and marketplace install
  - MCP Registry
  - hand-written Claude Desktop config with the PATH caveat
  - criteria section marked met
- [x] 7.4 Update SPEC.md: the `copperhead mcp` entry (not experimental, six tools, `copperhead-run/1`), and AC-26 for this change mapped 1:1 onto the delta scenarios. Mark `add-mcp-server` tasks 5.1 and 5.2 done, with pointers to this change.
- [x] 7.5 Draft the 0.16.0 release-notes section (the GitHub release body; the repo keeps no CHANGELOG file) calling out the BREAKING sync split for MCP hosts. Deliver it in the PR description.

## 8. Verification

- [x] 8.1 Run `npm run typecheck`, `npm run lint:md`, `openspec validate stabilize-mcp-distribution --strict`, and the full `npm test`. Record the results, naming any failure that also occurs on main.
  - 2026-12-30, macOS, KiCad 10.0.8. Typecheck clean. Markdown lint clean for tracked files (its two findings are in a git-ignored local run log). The change validates under `--strict`. The docs build makes 20 pages. `claude plugin validate --profile directory --strict` passes for the plugin, and `--strict` passes for the marketplace.
  - Full suite: 1885 passed, 7 failed, 25 skipped.
    - Four fail identically on clean `origin/main`: entry-point-parity (renamed PCB), gating-sync (finish gate), init-check (AC-2.1) and stage-completion (legibility). All four come from ERC `lib_symbol_mismatch` against this machine's installed Device library.
    - Three were 60 s timeouts under full-suite load: board-populate ×2 and draft-sheet-fit. Both files pass alone, 79 of 79.
- [x] 8.2 Real stdio round trip with the built `dist/` and `CLAUDE_PROJECT_DIR` set and no `--repo`. Verify that the handshake reports the package version, the six tools list with annotations, and `copperhead_sync` with `resolve` returns the named validation error.

## Workflow follow-up

- Land #367, then this change; release 0.16.0 with `npm version minor`, then tag `v0.16.0`.
- Confirm the MCP Registry entry at `https://registry.modelcontextprotocol.io/v0/servers?search=io.github.copperheadhq/copperhead`.
- Maintainer: request Verified status in the developer portal (Help and appeals → Request verified), then submit `plugins/copperhead` as a Plugin bundle.
- Follow-up change: generate a plugin `package-lock.json` after each publish to clear the directory's install warning.
- Archive order: `add-mcp-server`, then `add-run-protocol-handshake`, then this change.
