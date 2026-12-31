# run-protocol-handshake — Delta Spec

## ADDED Requirements

### Requirement: MCP surface in the capability record
The capability record SHALL include an `mcp` object with `protocol` `copperhead-run/1` and a `tools` array. Each entry SHALL give the tool's `name`, `schemaVersion`, `annotations` and whether it needs a model. Building the block SHALL NOT start an MCP server, load the MCP SDK, or need a repo, network or credential.

#### Scenario: The record lists the MCP tools
- **WHEN** `copperhead capabilities --json` runs outside any repository with no credentials
- **THEN** it exits 0 and `mcp.tools` lists the six pipeline tools with their schema versions and annotations

#### Scenario: The block is additive
- **WHEN** a consumer written for the Phase 0 record reads a record carrying the `mcp` block
- **THEN** `protocol` is still `copperhead-run/1` and the consumer accepts the record
