# safety-rails — Delta Spec

## ADDED Requirements

### Requirement: One egress module with profiles

`src/research/net.ts` SHALL be the only module that performs network I/O, and every request SHALL name a profile. Every profile SHALL allow only HTTPS, refuse hosts resolving to loopback, private, link-local or unique-local addresses, apply per-request and per-run timeouts and a streamed body cap, and retry only network errors, 408, 429 and 5xx honouring `Retry-After`.

#### Scenario: Private address refused

- **WHEN** a host a profile allows resolves to `10.0.0.5`
- **THEN** the request is refused before connecting, under every profile

### Requirement: The verification profile

The `verification` profile SHALL allow only the hosts fixed in code for each source, refuse redirects, abort bodies over 5 MiB, require a JSON content type, limit each source to its rate budget, and fetch no URL taken from the manifest or a response.

#### Scenario: Verification refuses a redirect

- **WHEN** a source host answers a `parts verify` lookup with a 302 to another host
- **THEN** the redirect is not followed and the lookup is recorded with status `http-302`

### Requirement: Network code is unreachable from offline paths

A test SHALL walk the import graph and fail if `src/research/net.ts` or any module under `src/research/sources/` is reachable from `src/kicad/`, `src/memory/`, the `check` or `export` command paths, or any `parts` command other than `verify`. Those paths MAY import offline modules that reach neither.

#### Scenario: Check stays network-free

- **WHEN** `check` runs on a repo with a verification record and source credentials set
- **THEN** no network call is made

#### Scenario: Offline reader is allowed

- **WHEN** `check` imports the record reader, which imports the mapping tables and neither `net.ts` nor `sources/`
- **THEN** the reachability test passes

### Requirement: Secrets never persist

Source credentials SHALL be read only from env vars; tokens SHALL be held in memory only, and token-endpoint traffic SHALL NOT be stored. Stored URLs SHALL keep only allowlisted query parameters.

#### Scenario: Signed query parameters are dropped

- **WHEN** an LCSC lookup's URL carries `key`, `nonce` and `signature`
- **THEN** the index line's URL carries none of them

### Requirement: Secrets are redacted in logs and refused in evidence

A secret SHALL be anything matching `sk-[A-Za-z0-9_-]+` or a token pattern, the value of any env var whose name ends in `_KEY`, `_SECRET` or `_TOKEN`, and the literal value of every credential a configured source or provider names. Before writing any evidence object, index line, verification record or other committed file, the bytes SHALL be scanned and a hit SHALL abort the write. Transcripts and run summaries SHALL instead have each secret replaced by a marker, and the write SHALL continue.

#### Scenario: Secret in a response

- **WHEN** a response body echoes the configured `LCSC_API_KEY` value
- **THEN** the write is refused with an error naming the source, and nothing containing the value is on disk

#### Scenario: A credential without a secret-looking name

- **WHEN** a transcript line contains the value of `DIGIKEY_CLIENT_ID`
- **THEN** the transcript is written with the value replaced by a marker
