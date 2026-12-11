# safety-rails — Delta Spec

## ADDED Requirements

### Requirement: One scoped egress module for part verification

All network I/O of part verification SHALL go through one module, which SHALL allow only HTTPS to the hosts fixed in code for each source, refuse redirects, refuse hosts resolving to loopback, private, link-local or unique-local addresses, apply per-request and per-run timeouts, abort bodies over 5 MiB, require a JSON content type, limit each source to its rate budget and retry only network errors, 408, 429 and 5xx honouring `Retry-After`. No URL from the manifest or a response SHALL be fetched. A test SHALL fail if `src/kicad/`, `src/memory/`, `check`, `export` or any other `parts` command imports the module.

#### Scenario: Check stays network-free

- **WHEN** `check` runs on a repo with a verification record and source credentials set
- **THEN** no network call is made

### Requirement: Secrets never persist

Source credentials SHALL be read only from env vars; tokens SHALL be held in memory only, and token-endpoint traffic SHALL NOT be stored. Stored URLs SHALL keep only allowlisted query parameters. Before writing any evidence object, index line, record or transcript, the bytes SHALL be scanned for the literal value of every configured credential and for token patterns, and a hit SHALL abort the write.

#### Scenario: Secret in a response

- **WHEN** a response body echoes the configured `LCSC_API_KEY` value
- **THEN** the write is refused with an error naming the source, and nothing containing the value is on disk
