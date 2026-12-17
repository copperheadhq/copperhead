# safety-rails: Delta Spec

## MODIFIED Requirements

### Requirement: Path sandboxing
All file tools SHALL resolve paths relative to the repo root and reject any path escaping it, also through a symbolic link. Network access from copperhead's own process SHALL exist only through the single egress module `src/research/net.ts`, used by `parts verify`, `datasheets fetch` and the research tools, each through its own profile (per the part-verification and part-research capabilities); every other module and the entire `check`/`verify` code path SHALL be network-free by construction. A search performed by an LLM provider's own search tool SHALL run only in an isolated search or finder session with none of copperhead's tools.

#### Scenario: Traversal rejected (AC-4.2)
- **WHEN** a tool call targets a path outside the repo root (e.g. `../../etc/hosts`)
- **THEN** the call is rejected with an error and no file outside the repo is read or written

#### Scenario: Symbolic link out of the repo rejected (AC-4.2)
- **WHEN** a tool call targets a path that passes through a symbolic link leading outside the repo root: a link to a folder or file outside, a link to a file that does not exist yet, a link whose target has `..` after another link, a chain of more than 40 links, or a path that cannot be checked (a loop of links, a path too long for the system, a folder that cannot be read)
- **THEN** the call is rejected with an error and no file outside the repo is read, written or changed, and `search` does not follow symbolic links

#### Scenario: No network outside the egress module
- **WHEN** the static import check runs over the codebase
- **THEN** no module other than `src/research/net.ts` references the network APIs, and neither `net.ts`, any module under `src/research/sources/`, nor the research tool, catalog, search-session or datasheet modules is reachable through the import graph from the `check` command path

#### Scenario: Agent loop keeps native search off
- **WHEN** a `do` run uses the `claude-code` or `codex` provider with research enabled
- **THEN** the agent loop's own sessions keep the provider's web search and fetch disabled, and searches happen only in isolated search sessions

### Requirement: Secret hygiene
API keys (LLM, part-data and search providers) SHALL exist only in env vars; `.env` and `.copperhead/runs/` SHALL be in `.gitignore` from the first commit. A secret is `sk-[A-Za-z0-9_-]+`, a token pattern, the value (8 characters or longer) of any env var ending in `_KEY`, `_SECRET` or `_TOKEN`, or any configured credential's value, including `BRAVE_API_KEY`. Transcripts and summaries SHALL redact secrets at write time; evidence, `docs/datasheets.json`, `docs/parts.citations.json`, sourcing snapshots and every other committed file SHALL refuse the write, scanning with the strict `sk-` form of add-part-verification D14.

#### Scenario: No keys anywhere (AC-4.1)
- **WHEN** the full test suite has run
- **THEN** no file in the repo tree, transcripts, or any commit matches `sk-[A-Za-z0-9_-]{20,}`

#### Scenario: gitignore from first commit (AC-4.3)
- **WHEN** the repo's first commit is inspected
- **THEN** `.gitignore` already includes `.env` and `.copperhead/runs/`

#### Scenario: Provider keys redacted
- **WHEN** a transcript or summary is written during a run whose environment contains part-data or search API keys
- **THEN** no value of any `*_KEY`, `*_SECRET`, or `*_TOKEN` environment variable, nor of any configured credential such as `DIGIKEY_CLIENT_ID`, appears in the written files
