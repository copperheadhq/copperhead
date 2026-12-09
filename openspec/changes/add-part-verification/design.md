# add-part-verification: Design

## Context

add-structured-part-specs gives every part typed, conditioned data, a registry with a substitution rule per field and one three-valued comparator (its D13). This change asks supplier catalogs whether the data is true. Research covered DigiKey Product Information v4 (official Swagger, API user agreement), Mouser Search API v1/v2 (Swagger, terms snippets, integrator reports), Nexar (part-limit and legal pages), LCSC (official OpenAPI docs, the live product endpoint), JLCPCB Components OpenAPI, jlcparts and kicad-jlcpcb-tools (code and workflows), and prior art for reproducible evidence (HAR/Polly/VCR, content-addressed stores, RFC 6901/9535/8785, in-toto and SLSA verification summaries, SSRF hardening). Decisions below cite what drove them.

## Goals / Non-Goals

**Goals:** every verdict is reproducible from recorded inputs and a reviewer can see exactly which supplier value produced it; a missing, ambiguous, stale or unreadable fact can never become a pass; the network surface is one module that a test can prove nothing else imports; no source's terms are broken by default.

**Non-goals:** agent research tools, datasheet caching, sourcing snapshots in `constraints.json` (add-part-research-tools); price, stock or lead-time checks (volatile, not identity); fuzzy or parametric search for substitutes; any LLM in the verdict path; signing records (the format stays compatible with adding DSSE later).

## Decisions

**D1. A `parts` subcommand, not part of `check`.** `copperhead parts verify [refs…] [--source s…] [--offline] [--as-of DATE] [--strict] [--dry-run] [--json]` is the only networked `parts` command. `check` stays network-free (AC-2.1) and only reads what `verify` recorded (D11). Exit 0 when no part is CONFLICT (and, with `--strict`, none is UNCONFIRMED); 1 on CONFLICT; 2 on a usage or configuration error. Quota exhaustion is not an error: the parts not reached are UNCONFIRMED with reason `quota` and a rerun continues from the local store.

**D2. Sources and why.** Each source is a module implementing `lookup(query) → Response`, `extract(Response) → Facts`, with its capabilities declared (identity, package, specs, lifecycle):

| source | credentials | used for | decision |
|---|---|---|---|
| `lcsc` | LCSC OpenAPI key + secret (application, SHA-1 signed query) | LCSC number → MPN, manufacturer, package, parameters | supported |
| `jlcpcb` | JLCPCB Components OpenAPI app id, access key, secret (HMAC-SHA256 `JOP` header) | LCSC number → MPN, manufacturer, package, parameters, basic/extended; batches of up to 1000 | supported |
| `digikey` | OAuth2 client credentials, free (120/min, 1000/day) | DigiKey number or MPN → identity, `Parameters`, `ProductStatus`, `Classifications` | supported; commits verdicts only (D9) |
| `lcsc-web` | none | the undocumented `wmsc.lcsc.com` product detail (`paramVOList`) | opt-in only (`--source lcsc-web` or config), labelled unofficial in every output |
| `jlcparts` | none | the jlcparts catalog snapshot, built daily from the official JLCPCB and LCSC APIs | planned behind a spike (task 1.1): the published artifact is a ~450 MB split zip of a SQLite file, and the project supports Node 20 with no SQLite or zip dependency |
| Mouser | n/a | n/a | **not supported**: its API terms forbid caching or storing any content, so no evidence can exist; its `ProductAttributes` rarely carry specs anyway |
| Nexar | n/a | n/a | **not supported**: terms cap storage at 24 hours and forbid distribution; the free tier is 100 parts for the life of the app, charged per returned hit |
| JLCPCB website endpoints | n/a | n/a | **not supported**: `jlcpcb.com/robots.txt` disallows `/api`, and the endpoints sit behind anti-bot protection |
| datasheets | n/a | n/a | **not a fact source**: PDF tables cannot be read by fixed rules; a datasheet URL is recorded as a link only |

No source is used unless its credentials are set (or, for `lcsc-web`, it is opted into). With none, `verify` exits 2 naming each source and the variables it needs. A part no source can look up is UNCONFIRMED with reason `no-source`, never VERIFIED.

**D3. Lookup by supplier number, then by MPN; exactly one candidate.** A part with an LCSC number is looked up by it at `lcsc`/`jlcpcb`/`lcsc-web`; with a DigiKey number, by that at `digikey`. Otherwise `digikey` is asked by MPN and narrowed by canonical manufacturer (add-structured-part-specs D14). DigiKey v4 rolls packaging variants into one product (`ProductVariations[]`), which is one candidate. Zero candidates give reason `not-found`; more than one surviving the MPN key and manufacturer filter give `ambiguous`. Both are UNCONFIRMED; nothing is ever picked by rank or similarity.

**D4. Facts come through versioned mapping tables.** Each source has a table, per category, from its parameter name to a registry field: LCSC `paramNameEn` (with `paramCode` when present), JLCPCB `parameterName`, DigiKey `ParameterText` and `ParameterId` (both recorded; the IDs are undocumented as stable, so a text/ID disagreement is reported). Unmapped parameters are ignored, never guessed. Every value goes through the same `units.ts` parser as the manifest; LCSC's pre-normalized `paramValueEnForSearch` is used only as a cross-check, and when the two disagree the fact is `unreadable`. Lifecycle words (`Active`, `Not For New Designs`, `Last Time Buy`, `Obsolete`, `Discontinued at DigiKey`, Mouser-style free text) map through a closed table; an unknown word is `unreadable`, never "active". The tables are data, with a version and a digest that become part of the policy (D8).

**D5. A fact is a value, a location and a hash.** `{source, field, raw, value, locator, evidence}` where `raw` is the exact JSON lexeme the source returned (`"50V"`), `value` the parsed base-unit number or canonical enum, `evidence` the SHA-256 of the response, and `locator` a tagged union: `{kind: "json-pointer", pointer: "/result/paramVOList/7/paramValueEn", select?: {array: "/result/paramVOList", key: "paramNameEn", equals: "Voltage Rated"}}`. The pointer (RFC 6901, ~20 lines, no dependency; RFC 9535 libraries are not in the trust path) re-extracts the exact node from the immutable bytes; the selector states the intent and must resolve to exactly one node, the same one, or the fact is `ambiguous`. Response JSON with duplicate object keys is refused (`JSON.parse` would silently keep the last).

**D6. Comparison reuses the registry comparator.** Identity and spec fields compare through add-structured-part-specs D13: MPN by key (never by lookalike folding), manufacturer by canonical name, package against the case derived from the footprint (its D18), specs by the field's rule with conditions required to match. A fact a source does not state, states under different conditions, or states unreadably is `unknown`. When a part is looked up by LCSC number, the returned MPN must equal the manifest MPN by key, or the part is CONFLICT: the #535 class, caught at the source.

**D7. Part status.** Per part, over every source checked:

- **CONFLICT**: any field is `mismatch` at any source (one source agreeing does not cancel another disagreeing; a human decides), or lifecycle is `obsolete`.
- **VERIFIED**: no mismatch, and MPN, manufacturer, package and every required spec of the part's category (with its discriminator, add-structured-part-specs D9) is `match` at one or more sources at least.
- **UNCONFIRMED** otherwise, with every reason listed (`not-found`, `ambiguous`, `no-source`, `quota`, `unreadable`, `conditions-differ`, `not-stated`, `stale`, `http-<status>`).

Alternates are verified the same way and get their own status; an alternate's CONFLICT is a CONFLICT of the part. `noPart` entries are skipped; `dnp` entries are verified (they may be fitted later).

**D8. Verdicts are a pure function; the clock is an input.** `verdicts = f(facts, manifest entry, policy, asOf)`. `policy` is `{version, digest}` where the digest is the SHA-256 of the RFC 8785 form of the registry rules, the unit tables, the manufacturer table and every source mapping table. `asOf` is the run's start time (RFC 3339 UTC), recorded, and replaced only by `--as-of`. Nothing in the verdict path reads the wall clock, the network or an RNG; a lint rule forbids `Date.now()`/`new Date()` outside the clock module. Retries, backoff jitter and rate limiting affect only when bytes arrive, never what is decided.

**D9. Evidence store: local, content-addressed, never committed.** Raw response bodies go to `.copperhead/evidence/objects/sha256/<2 hex>/<64 hex>`, named by the SHA-256 of the exact stored bytes (the decoded entity body: Node's `fetch` decompresses transparently, so the observed `Content-Encoding` is recorded instead), written to a temp file and renamed, skipped if present. `.copperhead/evidence/index.jsonl` records per response: source, source version, endpoint, redacted URL, request-body hash, status, allowlisted headers (`Content-Type`, `Date`, `ETag`, rate-limit headers), retrieval time, tool version. Non-2xx final responses are stored too, so `not-found` is provable. `.copperhead/evidence/` joins the `.gitignore` template beside `.copperhead/runs/`. `parts evidence gc` removes objects no index entry or record references. Why local only: every source's terms forbid or do not license redistribution (DigiKey §3.2(iv) "distribute or disclose … to any third parties", Mouser "cache, record … or otherwise store", Nexar §1.2(vi) 24 hours, LCSC/JLCPCB no data license).

**D10. The committed record: `docs/parts.verification.json`.** One record per checked entry and alternate, written in RFC 8785 form so the file hash equals the canonical hash:

```
{ ref, alternate?, entryDigest, policy: {version, digest}, asOf, tool: {name, version},
  lookups: [{source, query, evidence, status, retrievedAt, productUrl?, datasheetUrl?}],
  facts:   [{source, field, raw?, value?, locator, evidence}],
  verdicts:[{field, result: match|mismatch|unknown, reason?, facts: [index…]}],
  status: VERIFIED|CONFLICT|UNCONFIRMED, reasons: […] }
```

`entryDigest` is the SHA-256 of the canonical form of the manifest entry (plus the alternate when there is one). Each source declares its commit level: `lcsc`, `jlcpcb`, `lcsc-web` commit facts with `raw`/`value` (a few values per part, with the source URL); `digikey` commits verdicts, locators and hashes, without `raw`/`value`, because its agreement forbids disclosing DigiKey data. Output attributes each source by name (DigiKey §3.1.4). The record is kept out of the manifest (whose `verification` key add-structured-part-specs reserved): verifying must not change the manifest's hash or its BOM.md render.

**D11. What `check` does with the record (offline).** For each record whose ref still exists:

- `entryDigest` differs from the current entry: the record is **stale** (the part changed after it was verified); reported as a warning naming the ref, and the part counts as unverified.
- verdicts recomputed from the committed facts with the current policy differ from the recorded ones: if the record's policy digest equals the current one, the record was edited by hand or corrupted: **error**; if the policy changed, the record is reported as computed under an older policy (warning) and the new result is shown.
- a current (non-stale) record with status CONFLICT: **error**, exit 1. A known-wrong part is a check failure like ERC.
- verdict-only facts (DigiKey) cannot be recomputed without the local store; `check` checks their shape and that each verdict cites a lookup.

When the local store exists, `parts verify --offline` additionally re-reads every cited object, re-hashes it, re-extracts every fact at its pointer and selector, and requires the same `raw` and `value`: an edited, missing or tampered object makes that fact `unknown` with reason `evidence-missing` or `evidence-mismatch`. Hash checks detect corruption and edits, not a determined forger who rewrites object and index together; git history is the audit trail for that, and the record format leaves room for signatures.

**D12. Staleness is about lifecycle only, and relative to `asOf`.** Identity and specs of an MPN do not change; lifecycle does. A lifecycle fact older than `policy.lifecycleMaxAgeDays` (default 30) at `asOf` is `unknown` with reason `stale`. A rerun reuses a stored response for the same request when it is younger than `--max-age` (default 7 days) instead of calling the source, which also saves quota.

**D13. The network boundary.** `src/research/net.ts` is the only module that calls `fetch` (add-part-research-tools D1, implemented here):

- HTTPS only; each source's hosts are fixed in code (no configurable hosts for verification, and no manifest URL is ever fetched); redirects are refused (`redirect: "manual"`); a host resolving to a loopback, private, link-local or unique-local address is refused. DNS rebinding between the check and the connect is accepted as a residual risk because every host is a fixed public API host; pinning would need `undici` as a dependency.
- `AbortSignal.timeout` per request and per run; bodies streamed with a byte counter and aborted over 5 MiB (`Content-Length` is not trusted); `Content-Type` must be JSON.
- Per-source concurrency 1 and a token bucket sized from the source's published limits (DigiKey 120/min with the daily budget read from `X-RateLimit-Remaining`; LCSC 200/min, 1000/day); 408/429/5xx and network errors retry through `src/util/retry.ts` honouring `Retry-After`; the jitter RNG is injected.
- A test fails if anything under `src/kicad/`, `src/memory/`, the `check`/`export` paths or the other `parts` commands imports `src/research/`; the existing no-fetch guards stay.

**D14. Secrets.** Credentials live only in env vars (`LCSC_API_KEY`, `LCSC_API_SECRET`, `JLCPCB_APP_ID`, `JLCPCB_ACCESS_KEY`, `JLCPCB_SECRET_KEY`, `DIGIKEY_CLIENT_ID`, `DIGIKEY_CLIENT_SECRET`). OAuth tokens live in memory and are re-requested on `expires_in` minus a margin or on 401; token-endpoint traffic is never stored. Stored URLs are rebuilt from an allowlist of non-secret query parameters (LCSC signs its query with `key`, `nonce`, `signature`, which are dropped). Before any write (evidence object, index line, record, transcript), the bytes are scanned for the literal value of every configured secret and for token patterns; a hit aborts the write (fail closed). `redact.ts` gains the literal-value rule.

**D15. The export and verification.** `export bom` reads the record (offline): a part whose current record is CONFLICT refuses the export whatever the flags, naming the field and the source value. UNCONFIRMED and missing records change nothing in the export (verification is opt-in); `--json` carries each part's verification status and record age.

## Risks / Trade-offs

- **Credentials are a barrier.** LCSC and JLCPCB grant API access by application; DigiKey is self-service. Without any, `verify` cannot run; the keyless `lcsc-web` exists behind an opt-in, and the jlcparts snapshot spike may give a keyless default. The command never pretends: no source, no VERIFIED.
- **Unofficial endpoints change.** `lcsc-web` returning an unexpected shape yields `unreadable`/`ambiguous`, never a match; a mapping-table change changes the policy digest, so old records are recomputed visibly.
- **Terms are read, not litigated.** The commit levels in D10 follow the agreements as read on 2026-12-09; a source's level is one table entry. Asking DigiKey and LCSC/JLCPCB for written permission to commit facts is an open action, not a blocker.
- **Records without local evidence (fresh clone, CI)** can be recomputed from committed facts but not re-proven against bytes. That is the same trust level as any committed review note; `--offline` proof is available wherever the store exists.
- **Quota.** 1000 calls a day bounds a full re-verify of large designs; stored-response reuse (D12), JLCPCB batching and resumable runs keep it practical.

## Open Questions

- jlcparts snapshot (task 1.1): is there a published per-category artifact readable without a SQLite or zip dependency, and is its data license acceptable? If not, it stays out.
- Whether `lcsc-web` should become a default when no credentials are set. This design says no: an undocumented endpoint should be a choice, not a surprise.
- Whether to ask LCSC, JLCPCB and DigiKey for written permission to commit facts and raw excerpts (would let `check` re-prove more without a local store).
