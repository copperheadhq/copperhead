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

A secret SHALL be anything matching `sk-[A-Za-z0-9_-]+` or a token pattern, the value (8 characters or longer) of any env var whose name ends in `_KEY`, `_SECRET` or `_TOKEN`, and the literal value of every credential a configured source or provider names. Before writing any evidence object, index line, verification record or other committed file, the bytes SHALL be scanned for configured values, token patterns and the strict `sk-` form (16 or more key characters including a digit), and a hit SHALL abort the write. Transcripts and run summaries SHALL instead have each secret replaced by a marker, and the write SHALL continue.

#### Scenario: Secret in a response

- **WHEN** a response body echoes the configured `LCSC_API_KEY` value
- **THEN** the write is refused with an error naming the source, and nothing containing the value is on disk

#### Scenario: A page with a Slovak language link is stored

- **WHEN** a fetched page contains `hreflang="sk-SK"` and no configured credential or key-shaped token
- **THEN** the page is stored as evidence and nothing is refused

#### Scenario: A credential without a secret-looking name

- **WHEN** a transcript line contains the value of `DIGIKEY_CLIENT_ID`
- **THEN** the transcript is written with the value replaced by a marker

### Requirement: The web-evidence profile

The `web-evidence` profile SHALL allow only GET, send no cookies and no credential header, identify itself as `copperhead/<version>`, obey each host's `robots.txt` (a missing file allows, a 5xx disallows), follow at most 3 redirects with every hop checked again against HTTPS, the private-address rule, the denylist and the allowlist, accept only HTML, XHTML, plain text and PDF bodies up to 10 MiB, and limit each host to one request at a time and one a second. It SHALL be the only profile that fetches a URL it did not build. It SHALL NOT retry a 403 with another user agent.

#### Scenario: A redirect to a private address

- **WHEN** a proposed page redirects to `http://192.168.1.1/`
- **THEN** the redirect is not followed and the candidate gives no fact

#### Scenario: Credentials are never sent to a page

- **WHEN** a web check runs with supplier and provider credentials set
- **THEN** no request to a proposed page carries an `Authorization` header, a cookie or a credential value

### Requirement: The finder session is isolated

The finder SHALL run in a session with none of copperhead's tools and only the provider's own search: for `claude-code` the built-ins `WebSearch` and `WebFetch` and no other, in an empty temporary working directory; for `codex` `webSearchMode: "live"`, a read-only sandbox, no network access for commands and an empty temporary working directory. The agent loop's provider sessions SHALL keep their built-in tools disabled. The finder, the checker and the `web-evidence` profile SHALL be unreachable from the offline paths by the reachability test.

#### Scenario: The finder cannot touch the repo

- **WHEN** the finder runs with the `claude-code` provider
- **THEN** the session allows only `WebSearch` and `WebFetch`, its working directory is an empty temporary directory, and no file in the repo is read or written by it

#### Scenario: A page steers the finder to a private address

- **WHEN** the `claude-code` finder session asks `WebFetch` for a URL whose host resolves to a loopback or private address
- **THEN** the call is refused before it runs

#### Scenario: The agent loop still has no web tools

- **WHEN** `do` runs with the `claude-code` provider after a web check
- **THEN** the loop's session still has every built-in tool disabled

### Requirement: Third-party text is made safe before use

A quote SHALL be normalized (NFKC, whitespace collapsed, control characters, ANSI escapes and bidirectional overrides removed) before it is compared, printed or written, and committed quotes SHALL pass the fail-closed secret scan. Only the part's identity (MPN, manufacturer, supplier numbers) SHALL be sent to the finder, and each web run SHALL name the provider that searches before it starts.

#### Scenario: A quote with terminal escapes

- **WHEN** a page's matching sentence contains an ANSI escape sequence
- **THEN** the printed and committed quote contains no escape character
