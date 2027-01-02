# mcp-server — Delta Spec

## MODIFIED Requirements

### Requirement: Stdio MCP server exposing opaque pipeline tools
`copperhead mcp` SHALL start a stdio MCP server exposing exactly six tools: `copperhead_check`, `copperhead_do`, `copperhead_sync`, `copperhead_sync_resolve`, `copperhead_init`, and `copperhead_doctor`. The server SHALL expose no file-edit, raw-KiCad, or partial-loop tools, and SHALL open no network transport. Commands outside this set (including `create`, `draft`, `score`, `export`, `demo`, and `repl`) SHALL NOT be exposed.

#### Scenario: Tool list is the whole surface
- **WHEN** an MCP host requests the tool list
- **THEN** exactly the six named tools are returned, each with a JSON schema for inputs and a description stating what the pipeline guarantees

#### Scenario: No bypass surface exists
- **WHEN** the server's registered tools are enumerated in tests
- **THEN** no tool can mutate a repo file except by running the full gated `do`/`sync_resolve` pipeline, or `init`'s additive scaffold

#### Scenario: Adding a tool cannot silently widen the surface
- **WHEN** a tool is registered whose input schema accepts a filesystem path or which drives a single loop step
- **THEN** the surface-audit test fails, unless the path is the `copperhead_init` search path, which is permitted only because it is contained (below)

### Requirement: copperhead_sync tool
`copperhead_sync` SHALL run the deterministic verify phase and return the inconsistency report. It SHALL take no inputs, SHALL make no model or network call, and SHALL change no repo file. A call that passes a `resolve` argument SHALL be refused with a `validation` error that names `copperhead_sync_resolve`, and SHALL NOT be run as a verify-only call.

#### Scenario: Verify-only, always
- **WHEN** `copperhead_sync` is called
- **THEN** the result is the full inconsistency report and no repo file changes

#### Scenario: A caller still passing resolve is told where resolution moved
- **WHEN** `copperhead_sync` is called with `{ "resolve": true }`
- **THEN** the result is a `validation` error naming `copperhead_sync_resolve`, and no verify or resolve phase runs

### Requirement: Key handling and honest degradation
The server SHALL read API keys only from environment variables, including the host-supplied variables defined below. `copperhead_check`, `copperhead_sync`, `copperhead_init` and `copperhead_doctor` SHALL work with no key present; `copperhead_do` and `copperhead_sync_resolve` SHALL return a typed error naming the missing environment variable. Keys SHALL never be accepted as tool inputs nor appear in any tool result.

#### Scenario: Keyless host can still verify
- **WHEN** no API key env var is set and `copperhead_check` is called
- **THEN** the check runs and returns its report

#### Scenario: Keyless do degrades honestly
- **WHEN** no API key env var is set and `copperhead_do` is called
- **THEN** the result is a typed error naming the expected env vars, and no run is started

#### Scenario: Keyless resolve degrades honestly
- **WHEN** no API key env var is set, the verify phase finds resolvable drift, and `copperhead_sync_resolve` is called
- **THEN** the result is a typed `unavailable` error naming the expected env vars, and no repo file changes

### Requirement: Mutating tools are serialized per repo
The server SHALL serialize `copperhead_do`, `copperhead_sync_resolve`, and `copperhead_init` calls against the same repo, queueing or rejecting concurrent mutations with a typed busy error, while allowing concurrent `copperhead_check`, `copperhead_sync` and `copperhead_doctor` calls.

#### Scenario: Concurrent do calls do not interleave
- **WHEN** a second `copperhead_do` arrives while one is running
- **THEN** it is queued or receives a typed busy error, and the repo never sees interleaved runs

#### Scenario: A resolve during a do run is refused
- **WHEN** `copperhead_sync_resolve` is called while a `copperhead_do` run holds the repo
- **THEN** it receives a typed busy error and starts no loop

## REMOVED Requirements

### Requirement: Experimental status and unstable protocol version
**Reason**: The stabilization criteria are met. The run-protocol handshake exists, and the tool input schemas went unchanged from v0.11.0 through v0.15.x, four quiet minors. The surface is now declared stable under `copperhead-run/1`.
**Migration**: Hosts that read `serverInfo.version` as a `0.x` protocol version read the protocol from the server instructions or from `copperhead capabilities --json` (`protocol`, and the `mcp` block) instead. `serverInfo.version` now carries the copperhead package version.

## ADDED Requirements

### Requirement: copperhead_sync_resolve tool
`copperhead_sync_resolve` SHALL take no inputs. It SHALL run the verify phase, then run the gated resolve loop only on resolvable drift. It SHALL never start the loop while a requirement violation exists, and SHALL report a consistent design state without making a model call.

#### Scenario: Requirement violations are never auto-resolved
- **WHEN** `copperhead_sync_resolve` is called on a repo whose verify phase reports a requirement violation
- **THEN** the result is not-ok, names the violations, states they are never auto-resolved, and no loop runs

#### Scenario: Nothing to resolve needs no model
- **WHEN** `copperhead_sync_resolve` is called on a consistent repo with no API key set
- **THEN** the result is ok and says there is nothing to resolve

#### Scenario: Resolvable drift runs the gated loop
- **WHEN** `copperhead_sync_resolve` is called on a repo with resolvable drift and a model configured
- **THEN** the gated loop runs, and the result carries the report, whether the drift was resolved, the commit, the files touched and the transcript path

### Requirement: Stable surface reported through the run protocol
The server SHALL report `serverInfo.name` `copperhead` and `serverInfo.version` equal to the copperhead package version. Its instructions SHALL name the protocol `copperhead-run/1`. Each tool's `_meta` SHALL carry its `schemaVersion` and the protocol. The server SHALL declare no `0.` protocol version and announce no experimental status.

#### Scenario: The handshake names the package and protocol
- **WHEN** an MCP host completes the initialization handshake
- **THEN** `serverInfo.version` equals the `version` in copperhead's `package.json`, and the instructions contain `copperhead-run/1`

#### Scenario: Startup announces the protocol on stderr only
- **WHEN** `copperhead mcp` starts
- **THEN** stderr carries a line naming the copperhead version and `copperhead-run/1` with no experimental notice, and stdout carries only the JSON-RPC stream

#### Scenario: Server and handshake agree
- **WHEN** the tool list from the server is compared with the `mcp` block of `copperhead capabilities --json`
- **THEN** the tool names, schema versions and annotations are identical

### Requirement: Stability contract for the MCP surface
Within `copperhead-run/1`, a tool's name, an input's name and type, and the result envelope fields SHALL NOT be removed or change type, and no existing tool SHALL gain a required input or make an optional input required. Breaking any of these SHALL require a new protocol major. An additive change (a new tool, a new optional input, a new result field) SHALL keep the major, and a tool whose inputs change SHALL bump its `schemaVersion`.

#### Scenario: Removing an input is a breaking change
- **WHEN** a change removes or renames a tool input while the protocol stays `copperhead-run/1`
- **THEN** the surface snapshot test fails, naming the tool and the input

#### Scenario: A new required input is a breaking change
- **WHEN** a change adds a required input to an existing tool, or makes an optional input required, while the protocol stays `copperhead-run/1`
- **THEN** the surface snapshot test fails, naming the tool and the input

#### Scenario: An input change without a schema-version bump fails
- **WHEN** a tool's input schema changes and its `schemaVersion` does not
- **THEN** the surface snapshot test fails, naming the tool

#### Scenario: Regenerating the snapshot cannot accept a breaking change
- **WHEN** the snapshot is regenerated (`UPDATE_MCP_SURFACE=1`) while the live surface breaks the committed one, or the committed snapshot is missing and regeneration was not requested
- **THEN** the test fails and leaves the committed snapshot unchanged

### Requirement: Tool annotations state each tool's effects
Every tool SHALL carry a `title` and the MCP annotations `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`, set to its actual effects: `check`, `sync` and `doctor` are read-only and closed-world; `init` writes additively and is idempotent; `do` and `sync_resolve` are destructive and open-world.

#### Scenario: Read-only tools say so
- **WHEN** the tool list is requested
- **THEN** `copperhead_check`, `copperhead_sync` and `copperhead_doctor` have `readOnlyHint: true` and `openWorldHint: false`

#### Scenario: Mutating tools say so
- **WHEN** the tool list is requested
- **THEN** `copperhead_do` and `copperhead_sync_resolve` have `readOnlyHint: false`, `destructiveHint: true` and `openWorldHint: true`, and `copperhead_init` has `readOnlyHint: false`, `destructiveHint: false` and `idempotentHint: true`

#### Scenario: Every tool has a title
- **WHEN** the tool list is requested
- **THEN** every tool has a non-empty `title` and every tool name is 64 characters or fewer

### Requirement: Tool descriptions describe behavior only
Tool descriptions and server instructions SHALL state what each tool does, what it changes, and what it needs. They SHALL NOT direct the model's behavior toward other tools: no claim of being the only way to act, no instruction to avoid or prefer other tools, and no instruction to call a tool first. That guidance belongs in the companion skill.

#### Scenario: Descriptions carry no directives about other tools
- **WHEN** every tool description and the server instructions are scanned in tests
- **THEN** none contains "instead of", "only way", "do not use", "never edit", or "call this first"

### Requirement: Repo resolution at startup
With `--repo`, `copperhead mcp` SHALL serve that repo. Without it, the server SHALL serve the directory named by `CLAUDE_PROJECT_DIR` when it is set to a non-empty, expanded value, and the current working directory otherwise.

#### Scenario: A plugin host's project directory is used
- **WHEN** `copperhead mcp` starts with no `--repo`, `CLAUDE_PROJECT_DIR=/work/board`, and cwd `/`
- **THEN** the server serves `/work/board`

#### Scenario: An explicit repo wins
- **WHEN** `copperhead mcp --repo /a` starts with `CLAUDE_PROJECT_DIR=/b`
- **THEN** the server serves `/a`

#### Scenario: An unexpanded placeholder is ignored
- **WHEN** `copperhead mcp` starts with no `--repo` and `CLAUDE_PROJECT_DIR` set to the literal text `${CLAUDE_PROJECT_DIR}`
- **THEN** the server serves the current working directory

### Requirement: Host-supplied configuration
At startup, `copperhead mcp` SHALL treat any environment value that is only an unexpanded `${…}` placeholder as unset. A non-empty `COPPERHEAD_HOST_MODEL`, `COPPERHEAD_HOST_ANTHROPIC_API_KEY` or `COPPERHEAD_HOST_OPENAI_API_KEY` SHALL take precedence over `COPPERHEAD_MODEL`, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. An empty one SHALL leave the standard variable as it was.

#### Scenario: A host-supplied key is used
- **WHEN** `copperhead mcp` starts with `COPPERHEAD_HOST_ANTHROPIC_API_KEY` set and no `ANTHROPIC_API_KEY`
- **THEN** `copperhead_doctor` reports the Anthropic credential as present, and the key value appears in no result

#### Scenario: An empty host value keeps the shell's key
- **WHEN** `copperhead mcp` starts with `COPPERHEAD_HOST_OPENAI_API_KEY` empty and `OPENAI_API_KEY` set
- **THEN** the OpenAI credential still resolves

#### Scenario: A placeholder key is not a credential
- **WHEN** `copperhead mcp` starts with `COPPERHEAD_HOST_OPENAI_API_KEY` set to `${user_config.openai_api_key}` and no other key
- **THEN** `copperhead_do` returns the typed `unavailable` error naming the expected env vars, not an authentication failure from the provider
