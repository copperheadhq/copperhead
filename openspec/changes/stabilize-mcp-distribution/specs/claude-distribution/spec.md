# claude-distribution — Delta Spec

## Purpose

How copperhead is packaged and published for Claude and other MCP hosts: the Claude Code plugin and its marketplace, the MCP Registry entry, agreement on one version across every distribution file, and the privacy and disclosure documents a listing needs.

## ADDED Requirements

### Requirement: Claude Code plugin
The repository SHALL contain a Claude Code plugin at `plugins/copperhead/`. It SHALL hold a manifest, an MCP server entry, the companion skill and a README, and every file it runs SHALL live inside the plugin folder. `claude plugin validate` SHALL pass on it.

#### Scenario: The plugin validates
- **WHEN** `claude plugin validate plugins/copperhead` runs
- **THEN** it reports that validation passed

#### Scenario: The plugin's server is the pinned package
- **WHEN** the plugin's MCP server entry is read
- **THEN** its command is `npx` and its arguments are exactly `-y`, `copperhead@<version>` and `mcp`, where `<version>` is an exact version equal to `package.json`'s

#### Scenario: The server command names no variable
- **WHEN** the plugin's MCP server `command` and `args` are read
- **THEN** they contain no `${…}` variable reference; the project directory reaches the server through the environment

### Requirement: Plugin passes the directory's static checks
The plugin SHALL follow the directory's pre-submission rules: a kebab-case `name` of 64 characters or fewer, `version`, `description`, `author` and `license` set, a README of at least 40 words outside code blocks, only text files under 256 KiB, no symlinks, and credentials only through `sensitive` `userConfig` entries.

#### Scenario: Static rules hold
- **WHEN** the distribution test inspects `plugins/copperhead/`
- **THEN** every rule above holds, and the test names the file and rule for any that does not

#### Scenario: No credential is written into the plugin
- **WHEN** the plugin's files are scanned
- **THEN** no file contains a value matching an API-key pattern, and each key-bearing `env` value is a `${user_config.KEY}` reference to a `sensitive` option

### Requirement: Plugin configuration prompts
The plugin's `userConfig` SHALL offer optional `model`, `anthropic_api_key` and `openai_api_key` entries, with both keys `sensitive`. The server entry SHALL pass them as `COPPERHEAD_HOST_MODEL`, `COPPERHEAD_HOST_ANTHROPIC_API_KEY` and `COPPERHEAD_HOST_OPENAI_API_KEY`, so an option left empty never hides a key already in the user's environment.

#### Scenario: Options are optional
- **WHEN** the plugin is enabled and the user leaves every option empty
- **THEN** the plugin loads, and `copperhead_check` and `copperhead_doctor` work

### Requirement: Self-hosted marketplace
The repository root SHALL contain `.claude-plugin/marketplace.json` naming a marketplace that is not reserved and listing the `copperhead` plugin from `./plugins/copperhead`, so `/plugin marketplace add copperheadhq/copperhead` followed by `/plugin install copperhead@copperhead` installs it.

#### Scenario: The marketplace lists the plugin
- **WHEN** `.claude-plugin/marketplace.json` is read
- **THEN** it has a `name` that does not start with `claude-` or `anthropic-`, an `owner.name`, and a `plugins` entry named `copperhead` whose `source` is `./plugins/copperhead`

### Requirement: Plugin README discloses runtime behavior
The plugin README SHALL state what the plugin runs (the `copperhead` npm package via `npx`, `kicad-cli`, `git`, `openspec`), what it sends (design content to the model provider the user configures, only from `copperhead_do` and `copperhead_sync_resolve`), what it fetches (the npm package), and what it writes. It SHALL include at least three example prompts and link the privacy policy.

#### Scenario: The disclosures are present
- **WHEN** the distribution test reads the plugin README
- **THEN** it names each program the plugin runs, the model provider data flow, the npm download, the privacy policy URL, and at least three example prompts

### Requirement: MCP Registry entry
The repository root SHALL contain a `server.json` conforming to the MCP Registry schema. It SHALL be named `io.github.copperheadhq/copperhead`, describe the npm package `copperhead` with stdio transport and the positional `mcp` argument, and list the environment variables the server reads. `package.json` SHALL carry the same `mcpName`.

#### Scenario: Ownership fields agree
- **WHEN** `server.json` and `package.json` are read
- **THEN** `server.json.name` equals `package.json.mcpName`, and the npm package entry's `identifier` is `copperhead`

#### Scenario: The entry validates against the schema
- **WHEN** `server.json` is validated against the pinned registry schema in tests
- **THEN** it validates, and its `description` is 100 characters or fewer

### Requirement: One version across distribution files
The versions in `plugins/copperhead/.claude-plugin/plugin.json`, `server.json` (server and package), and the plugin's `npx` pin SHALL equal `package.json`'s `version`, and the marketplace entry SHALL carry no version of its own, so `plugin.json` is the only plugin version. `npm version` SHALL rewrite all of them.

#### Scenario: Drift fails the suite
- **WHEN** any distribution file names a version other than `package.json`'s
- **THEN** the distribution test fails, naming the file and both versions

#### Scenario: A version bump carries every file
- **WHEN** `npm version <next> --no-git-tag-version` runs
- **THEN** every distribution file names `<next>`

### Requirement: Registry publication on release
The release workflow SHALL publish `server.json` to the MCP Registry after `npm publish` succeeds. It SHALL authenticate with GitHub OIDC, use an `mcp-publisher` pinned to a release and verified by its signature, and wait for the npm version to be visible before publishing.

#### Scenario: Registry publishing follows npm
- **WHEN** a `v*` tag runs the release workflow and `npm publish` succeeds
- **THEN** a later job verifies `mcp-publisher`, waits for the npm version, logs in with `github-oidc`, and publishes `server.json`

#### Scenario: A failed npm publish publishes nothing to the registry
- **WHEN** `npm publish` fails
- **THEN** the registry job does not run

### Requirement: Public privacy policy
copperhead SHALL publish a privacy policy at an HTTPS URL on docs.copperhead.sh. It SHALL cover what copperhead collects (nothing of its own: no telemetry), what leaves the machine and to whom, what it stores locally and for how long, third-party sharing, and how to make contact. The plugin manifest and README SHALL link it.

#### Scenario: The policy is linked where a listing reads it
- **WHEN** the plugin manifest and README are read
- **THEN** `privacyPolicyUrl` and the README both name the docs.copperhead.sh privacy page, and the docs site builds that page
