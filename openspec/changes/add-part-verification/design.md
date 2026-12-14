# add-part-verification: Design

## Context

add-structured-part-specs gives every part typed, conditioned data, a registry with a substitution rule per field and one three-valued comparator (its D13). This change asks supplier catalogs whether the data is true. Research covered DigiKey Product Information v4 (official Swagger, API user agreement), Mouser Search API v1/v2 (Swagger, terms snippets, integrator reports), Nexar (part-limit and legal pages), LCSC (official OpenAPI docs, the live product endpoint), JLCPCB Components OpenAPI, jlcparts and kicad-jlcpcb-tools (code and workflows), and prior art for reproducible evidence (HAR/Polly/VCR, content-addressed stores, RFC 6901/9535/8785, in-toto and SLSA verification summaries, SSRF hardening). Decisions below cite what drove them.

## Goals / Non-Goals

**Goals:** every verdict is reproducible from recorded inputs and a reviewer can see exactly which supplier value produced it; a missing, ambiguous, stale or unreadable fact can never become a pass; the network surface is one module that a test can prove nothing else imports; no source's terms are broken by default.

**Non-goals:** agent research tools, datasheet caching, sourcing snapshots in `constraints.json` (add-part-research-tools); price, stock or lead-time checks (volatile, not identity); fuzzy or parametric search for substitutes; any LLM in the verdict path; signing records (the format stays compatible with adding DSSE later).

## Diagrams

- [Workflow](diagrams/workflow.png): the plain-language steps, from looking a part up to the result and what a person does with a conflict.
- [Component architecture](diagrams/architecture.png): inputs, the networked lookup boundary, extraction, merge and comparison, the status rules, outputs, the offline readers of the committed record, and a contract for every command.
- [Data model](diagrams/data-model.png): every field of `docs/parts.verification.json` (records, lookups, facts, verdicts, acceptances), the evidence store, the sources, status rules and reason codes, and what `check` does with each record.

The diagrams summarize the decisions below; where they differ, this document wins.

## Decisions

**D1. A `parts` subcommand, not part of `check`.** `copperhead parts verify [refs…] [--source s…] [--offline] [--as-of DATE] [--strict] [--dry-run] [--json]` is the only networked `parts` command; `copperhead parts accept <ref> <field> --source <id> --reason <text>` records a human's acceptance of one mismatch, offline (D17). `check` stays network-free (AC-2.1) and only reads what `verify` recorded (D11). Exit 0 when no part is CONFLICT (and, with `--strict`, none is UNCONFIRMED); 1 on CONFLICT; 2 on a usage or configuration error. Quota exhaustion is not an error: the parts not reached are UNCONFIRMED with reason `quota` and a rerun continues from the local store.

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

No source is used for an online lookup unless its credentials are set (or, for `lcsc-web`, it is opted into). `--offline` needs no credentials: it makes no call and replays the sources named in each record's lookups from the local store. Online, with no usable source, `verify` exits 2 naming each source and the variables it needs. A part no source can look up is UNCONFIRMED with reason `no-source`, never VERIFIED.

**D3. Lookup by supplier number, then by MPN; exactly one candidate.** A part with an LCSC number is looked up by it at `lcsc`/`jlcpcb`/`lcsc-web`; with a DigiKey number, by that at `digikey`. Otherwise `digikey` is asked by MPN and narrowed by canonical manufacturer (add-structured-part-specs D14). DigiKey v4 rolls packaging variants into one product (`ProductVariations[]`), which is one candidate. Zero candidates give reason `not-found`; more than one surviving the MPN key and manufacturer filter give `ambiguous`. Both are UNCONFIRMED; nothing is ever picked by rank or similarity.

**D4. Facts come through versioned mapping tables.** Each source has a table, per category, from its parameter name to a registry field: LCSC `paramNameEn` (with `paramCode` when present), JLCPCB `parameterName`, DigiKey `ParameterText` and `ParameterId` (both recorded; the IDs are undocumented as stable, so a text/ID disagreement is reported). Unmapped parameters are ignored, never guessed. Every value goes through the same `units.ts` parser as the manifest; LCSC's pre-normalized `paramValueEnForSearch` is used only as a cross-check, and when the two disagree the fact is `unreadable`. Lifecycle words (`Active`, `Not For New Designs`, `Last Time Buy`, `Obsolete`, `Discontinued at DigiKey`, Mouser-style free text) map through a closed table; an unknown word is `unreadable`, never "active". The tables are data, with a version and a digest that become part of the policy (D8).

**D5. A fact is a value, a location and a hash.** `{source, field, raw, value, locator, evidence}` where `raw` is the exact JSON lexeme the source returned (`"50V"`), `value` the parsed base-unit number or canonical enum, `evidence` the SHA-256 of the response, and `locator` a tagged union: `{kind: "json-pointer", pointer: "/result/paramVOList/7/paramValueEn", select?: {array: "/result/paramVOList", key: "paramNameEn", equals: "Voltage Rated"}}`. The pointer (RFC 6901, ~20 lines, no dependency; RFC 9535 libraries are not in the trust path) re-extracts the exact node from the immutable bytes; the selector states the intent and must resolve to exactly one node, the same one, or the fact is `ambiguous`. Response JSON with duplicate object keys is refused (`JSON.parse` would silently keep the last).

**D6. Comparison reuses the registry comparator.** Identity and spec fields compare through add-structured-part-specs D13: MPN by key (never by lookalike folding), manufacturer by canonical name, package as below, specs by the field's rule with conditions required to match. A fact a source does not state, states under different conditions, or states unreadably is `unknown`. When a part is looked up by LCSC number, the returned MPN must equal the manifest MPN by key, or the part is CONFLICT: the #535 class, caught at the source.

*Package is compared only where the footprint determines it.* add-structured-part-specs D18 derives a case only for chip passives, from a footprint name that carries an EIA code (`C_0603_1608Metric`, `R_0402_1005Metric`). When that derivation yields a case, the source's package string is parsed to an EIA case through the source's mapping table (LCSC `0603`, DigiKey `0603 (1608 Metric)`) and compared with it; a different case is a `mismatch`, a string the table cannot read is `unknown` (`unreadable`). When the derivation yields nothing (an IC, transistor, diode, connector, module, or a passive on a non-chip footprint), package is `unknown` with reason `not-comparable` and is **not** required for VERIFIED. Two reasons make that safe rather than a hole: those categories are MPN-identified, and the ordering code fixes the package (`STM32F103C8T6` is LQFP-48, `STM32F103CBU6` is UFQFPN-48), so an MPN `match` by key at a source already pins it; and whether the footprint fits the part's pins is stage 3's pad check (`checkPinsAgainstPads`), which runs on every design. The source's package string is still recorded as a fact, so a reviewer sees it. A per-source package vocabulary that maps `LQFP-48` and `48-LQFP` to footprints is an open question, not part of this change.

**D7. Part status.** Per part, over every source checked:

- **CONFLICT**: any field is `mismatch` at any source and no current acceptance covers it (one source agreeing does not cancel another disagreeing; a human decides, and records the decision with `parts accept`, D17), or lifecycle is `obsolete` and no current acceptance covers it.
- **VERIFIED**: no unaccepted mismatch, and MPN, manufacturer, package (only where D6 makes it comparable) and every required spec of the part's category (with its discriminator, add-structured-part-specs D9) is `match` at one or more sources at least. An accepted mismatch is not a match: the field still needs a `match` at another source.
- **UNCONFIRMED** otherwise, with every reason listed (`not-found`, `ambiguous`, `no-source`, `quota`, `unreadable`, `conditions-differ`, `not-stated`, `stale`, `accepted-mismatch`, `http-<status>`). `not-comparable` is listed in the output but is never a reason by itself.

Status is computed from the verdicts and the acceptances, never stored as an independent input.

Alternates are verified the same way and get their own status; an alternate's CONFLICT is a CONFLICT of the part. `noPart` entries are skipped; `dnp` entries are verified (they may be fitted later).

**D8. Verdicts are a pure function; the clock is an input.** `verdicts = f(facts, manifest entry, policy, asOf)`. `policy` is `{version, digest}` where the digest is the SHA-256 of the RFC 8785 form of the registry rules, the unit tables, the manufacturer table and every source mapping table. `asOf` is the run's start time (RFC 3339 UTC), recorded, and replaced only by `--as-of`. `--offline` reuses each record's recorded `asOf` unless `--as-of` is given: a replay asks "what did the evidence say then", so the same evidence gives byte-identical records, and a replay a month later cannot turn a lifecycle fact `stale` by itself. Nothing in the verdict path reads the wall clock, the network or an RNG; a lint rule forbids `Date.now()`/`new Date()` outside the clock module. Retries, backoff jitter and rate limiting affect only when bytes arrive, never what is decided.

**D9. Evidence store: local, content-addressed, never committed.** Raw response bodies go to `.copperhead/evidence/objects/sha256/<2 hex>/<64 hex>`, named by the SHA-256 of the exact stored bytes (the decoded entity body: Node's `fetch` decompresses transparently, so the observed `Content-Encoding` is recorded instead), written to a temp file and renamed, skipped if present. `.copperhead/evidence/index.jsonl` records per response: source, source version, endpoint, redacted URL, request-body hash, status, allowlisted headers (`Content-Type`, `Date`, `ETag`, rate-limit headers), retrieval time, tool version. Non-2xx final responses are stored too, so `not-found` is provable. `.copperhead/evidence/` joins the `.gitignore` template beside `.copperhead/runs/`. `parts evidence gc` removes objects no index entry or record references. Why local only: every source's terms forbid or do not license redistribution (DigiKey §3.2(iv) "distribute or disclose … to any third parties", Mouser "cache, record … or otherwise store", Nexar §1.2(vi) 24 hours, LCSC/JLCPCB no data license).

**D10. The committed record: `docs/parts.verification.json`.** The file is `{ records: [...], acceptances: [...] }`: one record per checked entry and alternate, plus the acceptances of D17, written the way add-structured-part-specs D19 writes the manifest: pretty-printed (two-space indent), a fixed key order, records in natural refdes order with each alternate after its entry, acceptances in the order added. The file's hash (`verificationSha256` in `--json` outputs) is the SHA-256 of its RFC 8785 canonical form, computed, never of the bytes on disk. An RFC 8785 file is one line, so every re-verify would be a one-line diff no reviewer could read, against the goal that a reviewer sees which supplier value produced a verdict. A record:

```
{ ref, alternate?, entryDigest, policy: {version, digest}, asOf, tool: {name, version},
  lookups: [{source, query, evidence, status, retrievedAt, productUrl?, datasheetUrl?}],
  facts:   [{source, field, raw?, value?, locator, evidence}],
  verdicts:[{field, source, result: match|mismatch|unknown, reason?, facts: [index…], accepted?: index}],
  status: VERIFIED|CONFLICT|UNCONFIRMED, reasons: […] }
```

`entryDigest` is the SHA-256 of the canonical form of the manifest entry (plus the alternate when there is one). Each source declares its commit level: `lcsc`, `jlcpcb`, `lcsc-web` commit facts with `raw`/`value` (a few values per part, with the source URL); `digikey` commits verdicts, locators and hashes, without `raw`/`value`, because its agreement forbids disclosing DigiKey data. Output attributes each source by name (DigiKey §3.1.4). The record is kept out of the manifest (whose `verification` key add-structured-part-specs reserved): verifying must not change the manifest's hash or its BOM.md render.

This record is the only place a part's status and lifecycle verdict live. add-part-research-tools keeps no status of its own (its `VERIFIED(datasheet)` flag is dropped) and no lifecycle of its own. The manifest's `lifecycle` field (add-structured-part-specs D10) is the agent's note at selection time and never gates anything. The format leaves room for a second evidence kind: a lookup with `source: "datasheet"` whose locator is a cached file, page and verbatim quote and whose evidence is the hash of the extracted text (the citation shape of add-part-research-tools and of the datasheet pinout check), compared through the same comparator. Nothing here implements it.

**D11. What `check` does with the record (offline).** For each record whose ref still exists:

- `entryDigest` differs from the current entry: the record is **stale** (the part changed after it was verified); reported as a warning naming the ref, and the part counts as unverified.
- verdicts recomputed from the committed facts with the current policy differ from the recorded ones: if the record's policy digest equals the current one, the record was edited by hand or corrupted: **error**; if the policy changed, the record is reported as computed under an older policy (warning) and the new result is shown.
- `status` and `reasons` are recomputed from the verdicts and acceptances by D7, alternates included, and every gate (`check`, `export`, `parts verify`) uses the computed status. A recorded `status` or `reasons` that differs from the computed one is an **error** whatever the policy digest: otherwise editing only `"CONFLICT"` to `"VERIFIED"` would leave every verdict unchanged, pass the verdict recompute, and open the gate. The stored status is kept for readers of the file, never trusted.
- a current (non-stale) record whose computed status is CONFLICT: **error**, exit 1. A known-wrong part is a check failure like ERC.
- an accepted mismatch (a verdict whose `accepted` names an acceptance with the record's `entryDigest`) is listed with its reason and does not fail `check`. For a source that commits `raw`, `check` also recomputes the acceptance's fact digest from the committed `raw`; a digest that no longer matches means the acceptance lapsed, and the mismatch counts again. For a verdict-only source, the `accepted` link is checked for shape, at the same trust level as that source's verdicts.
- verdict-only facts (DigiKey) cannot be recomputed without the local store; `check` checks their shape and that each verdict cites a lookup of that source in the same record, reports them as not recomputable, and does not treat them as differing (so a correct DigiKey-verified repo passes on a fresh clone). Their status still counts, since status is computed from verdicts, which are committed.

When the local store exists, `parts verify --offline` additionally re-reads every cited object, re-hashes it, re-extracts every fact at its pointer and selector, and requires the same `raw` and `value`: an edited, missing or tampered object makes that fact `unknown` with reason `evidence-missing` or `evidence-mismatch`. Hash checks detect corruption and edits, not a determined forger who rewrites object and index together; git history is the audit trail for that, and the record format leaves room for signatures.

**D12. Staleness is about lifecycle only, and relative to `asOf`.** Identity and specs of an MPN do not change; lifecycle does. A lifecycle fact older than `policy.lifecycleMaxAgeDays` (default 30) at `asOf` is `unknown` with reason `stale`. A rerun reuses a stored response for the same request when it is younger than `--max-age` (default 7 days) instead of calling the source, which also saves quota.

Verdicts never read the clock, so a record says "active" for as long as it exists: a part verified in 2026 would still pass `check` in 2029 after it went obsolete. `check` and `export bom --json` therefore also compare each current record's `asOf` with today, and warn, naming the ref and the age, when it is older than `policy.lifecycleMaxAgeDays`. This reads the clock only for the warning, outside the verdict path; it never changes a verdict, a status or an exit code, and the fix it points to is a fresh `parts verify`.

**D13. The network boundary.** `src/research/net.ts` is the only module in the codebase that calls `fetch`. This change builds it; add-part-research-tools (its D1) extends it with a profile of its own instead of building a second one. Every request names a profile, and a profile can only tighten the rules every profile shares:

- **Shared by every profile:** HTTPS only; a host resolving to a loopback, private, link-local or unique-local address is refused; `AbortSignal.timeout` per request and per run; bodies streamed with a byte counter and aborted over the profile's cap (`Content-Length` is not trusted); per-host concurrency and rate budget; retries through `src/util/retry.ts` honouring `Retry-After`, with the jitter RNG injected; credentials never appear in a logged or stored URL (D14). DNS rebinding between the check and the connect is accepted as a residual risk; pinning would need `undici` as a dependency.
- **`verification` profile (this change):** each source's hosts are fixed in code (no configurable hosts, and no URL from the manifest or a response is ever fetched); redirects are refused (`redirect: "manual"`); `Content-Type` must be JSON; cap 5 MiB; per-source concurrency 1 and a token bucket sized from the source's published limits (DigiKey 120/min with the daily budget read from `X-RateLimit-Remaining`; LCSC 200/min, 1000/day); 408/429/5xx and network errors retry.
- **`research` profile (add-part-research-tools):** its rules (configured hosts, redirects followed with every hop re-validated, PDF downloads up to `research.maxPdfMB`) are specified there, not here.
- **Reachability, not directory, is what is banned.** A test walks the import graph and fails if `net.ts` or anything under `src/research/sources/` is reachable from `src/kicad/`, `src/memory/`, the `check` and `export` command paths or the other `parts` commands. Those paths may import the offline modules they need (`record.ts`, `maps/`), which import neither. The existing no-fetch guards stay.

**D14. Secrets.** Credentials live only in env vars (`LCSC_API_KEY`, `LCSC_API_SECRET`, `JLCPCB_APP_ID`, `JLCPCB_ACCESS_KEY`, `JLCPCB_SECRET_KEY`, `DIGIKEY_CLIENT_ID`, `DIGIKEY_CLIENT_SECRET`). OAuth tokens live in memory and are re-requested on `expires_in` minus a margin or on 401; token-endpoint traffic is never stored. Stored URLs are rebuilt from an allowlist of non-secret query parameters (LCSC signs its query with `key`, `nonce`, `signature`, which are dropped). One rule set in `redact.ts` serves this change and add-part-research-tools (its D9):

- **What is a secret:** anything matching `sk-[A-Za-z0-9_-]+`; the value of every env var whose name ends in `_KEY`, `_SECRET` or `_TOKEN`; and the literal value of every credential a configured source or provider names, which catches names the suffix rule misses (`DIGIKEY_CLIENT_ID`, `JLCPCB_APP_ID`, `NEXAR_CLIENT_ID`). Bearer and OAuth token patterns count too.
- **What happens on a match depends on what is written.** Transcripts and run summaries are local, gitignored prose: the value is replaced with a marker and the write continues. Evidence objects, index lines, `docs/parts.verification.json` and any other committed file fail closed, and the write is refused naming the source. Evidence must stay byte-for-byte or its hash breaks, so it cannot be redacted, only refused; a committed file becomes public, so refusing is the safe side.

**D15. The export and verification.** `export bom` reads the record (offline): a part whose current record's computed status (D11) is CONFLICT refuses the export whatever the flags, naming the field and the source value. An accepted mismatch does not refuse it; `--json` lists it with its reason. UNCONFIRMED and missing records change nothing in the export (verification is opt-in); `--json` carries each part's verification status and record age.

**D16. A partial run merges per (ref, source); it never drops another source's result.** `parts verify C5 --source jlcpcb` must not erase a DigiKey conflict on C5 (that would launder it away by rerunning against a friendlier source), and must not leave the old record untouched either. The writer therefore:

- keeps every record for a ref the run did not check, byte for byte;
- for a checked ref whose `entryDigest` is unchanged, replaces a source's lookups and facts only when this run got a final response from that source for the part (any 2xx, or a not-found); a source not asked this run, or whose attempt ended in `quota`, a network error or a 5xx, keeps its earlier lookups and facts, and the output says which were kept;
- for a checked ref whose `entryDigest` changed, keeps no earlier lookups or facts (they answered a question about a different entry) and names the sources dropped;
- recomputes verdicts and status over the merged facts with this run's `asOf`, so a kept lifecycle fact can go `stale`.

Acceptances are never written by `parts verify`; it reads them (D17).

**D17. A human's decision on a mismatch is a committed acceptance.** Distributors state fields wrongly (see Risks). When DigiKey lists C5 at 16 V and the datasheet and manifest say 25 V, C5 is CONFLICT, `check` (the pre-commit hook) fails and the export refuses; without a recorded decision the only ways out are deleting the record or editing a correct manifest. So `copperhead parts accept C5 voltage --source digikey --reason "datasheet p.3: 25 V"` appends, offline, to `acceptances`:

```
{ ref, alternate?, field, source, entryDigest, factDigest, reason, acceptedAt }
```

- `factDigest` is the SHA-256 of the canonical form of `{source, field, raw}` of the mismatching fact, computed from the record's `raw` or, for a verdict-only source, from the local store. It binds the acceptance to that value, not to the whole response, so a response that changes only in stock or price keeps it; a different value, or a changed manifest entry (`entryDigest`), lapses it and the mismatch counts again.
- `reason` must be non-empty. `acceptedAt` comes from the clock module. The entry is a reviewable line in a committed file; git history records who added it.
- `mpn` and `manufacturer` mismatches cannot be accepted (exit 2): a wrong MPN behind an LCSC number places a different part at JLCPCB (#535), and the fix is the manifest, not a note.
- An `obsolete` lifecycle can be accepted (`parts accept U3 lifecycle --source digikey --reason "500 in stock, last order 2027"`). Without that, an obsolete part is a CONFLICT with no way out but replacing it, even for a team holding enough stock. The acceptance binds to the lifecycle word the source returned, so a source that later stops listing the part as obsolete, or an edited entry, lapses it.
- `parts verify` reads acceptances: a mismatch whose `(ref, alternate, field, source)` matches one with equal `entryDigest` and `factDigest` gets `accepted` set to its index and does not make the part CONFLICT (D7). An acceptance that matches nothing is reported as lapsed and kept; removing it is a human's edit.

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
- A per-source package vocabulary (`LQFP-48`, `48-LQFP`, `LQFP48` to one normalized key, and footprint-name parsing on the KiCad side) would let package be compared for actives too (D6). Until then, actives rely on the MPN and the stage-3 pad check.
- An acceptance's `factDigest` for a verdict-only source (DigiKey) is a hash of one short value, which a reader could guess by hashing candidates. Whether that counts as disclosing DigiKey data under its agreement is unresolved; if it does, those acceptances bind to the entry digest and the fact's locator instead and lapse on every fresh response.
