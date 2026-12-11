# add-part-verification: Tasks

Status (2026-12-09): planned, not started. Depends on add-structured-part-specs groups 5–8 (registry rules, comparator, MPN keys, manufacturer table, canonical hash).

## 1. Spikes and prerequisites

- [ ] 1.1 Spike: jlcparts snapshot as a keyless source. Find a published artifact readable without a SQLite or zip dependency on Node 20, and its data terms; record the outcome in design.md (adopt as source `jlcparts`, or close the open question)
- [ ] 1.2 Capture one recorded response per supported source (lcsc, jlcpcb, digikey, lcsc-web) with credentials removed, as test fixtures under `test/fixtures/verify/`; confirm field names used in the mapping tables against them
- [ ] 1.3 Amend add-part-research-tools (design D1, D9 and tasks) to state that the egress module and secret redaction land in this change

## 2. Boundary and secrets (D13, D14)

- [ ] 2.1 `src/research/net.ts`: HTTPS-only fixed host allowlist per source, `redirect: "manual"` refusal, private-address refusal after lookup, `AbortSignal.timeout`, streamed 5 MiB cap, JSON content-type check, per-source concurrency 1 and token bucket, retry through `util/retry.ts` with `Retry-After`, injected clock and RNG; tests against a local `http.createServer` (not-found, 429 with `Retry-After`, 5xx, timeout, oversized body, redirect, wrong content type)
- [ ] 2.2 Import-ban test: nothing under `src/kicad/`, `src/memory/`, `check`, `export` or the other `parts` commands imports `src/research/`; existing no-fetch guards stay green
- [ ] 2.3 `redact.ts`: literal-value redaction of configured credentials; the fail-closed pre-write scan used by every writer in this change; tests with a secret echoed in a body, a URL and a header

## 3. Evidence and record (D5, D9, D10)

- [ ] 3.1 `src/research/evidence.ts`: content-addressed object store (temp + rename, skip if present), `index.jsonl`, allowlisted headers and query parameters, non-2xx stored, `--max-age` reuse, `gc`; `.copperhead/evidence/` added to the `.gitignore` template and to `init`
- [ ] 3.2 JSON Pointer resolve (RFC 6901) and key-selector resolve with exactly-one rule; duplicate-key JSON refusal; tests for escaping, out-of-range, zero and two selector matches
- [ ] 3.3 `src/research/record.ts`: RFC 8785 writer and reader for `docs/parts.verification.json`, entry digest, per-source commit level (facts vs verdicts-only), recompute-from-facts

## 4. Sources and mapping (D2, D3, D4)

- [ ] 4.1 `sources/lcsc.ts` (signed query), `sources/jlcpcb.ts` (`JOP` HMAC header, batching ≤ 1000), `sources/digikey.ts` (client-credentials token in memory, `productdetails` by DigiKey number or MPN, `manufacturerId` narrowing, locale headers pinned), `sources/lcsc-web.ts` (opt-in, unofficial label); each declares capabilities and commit level
- [ ] 4.2 `maps/*.ts`: per-source, per-category parameter → registry field tables, lifecycle word table, versioned; table-driven test that every required registry field of every category has a mapping in one or more supported sources, or is listed as `not-stated` by design
- [ ] 4.3 Lookup policy: supplier number first, MPN + canonical manufacturer fallback, `not-found`/`ambiguous`, packaging variants as one candidate

## 5. Verdicts (D6, D7, D8, D12)

- [ ] 5.1 `src/research/verify.ts`: facts → registry comparator → per-field verdicts → part status with reasons; LCSC-MPN cross-check; alternates; `dnp` verified, `noPart` skipped
- [ ] 5.2 Policy object (version + digest over registry rules, unit, manufacturer and mapping tables); `asOf` from the injected clock; lint rule against `Date.now()`/`new Date()` outside the clock module; lifecycle staleness
- [ ] 5.3 Determinism tests: online-then-offline records byte-identical; tampered object → `evidence-mismatch`; missing object → `evidence-missing`; no credentials → no VERIFIED; sources disagreeing → CONFLICT; unknown never counts as match

## 6. Commands (D1, D11, D15)

- [ ] 6.1 `parts verify` options, exit codes, `--json`, attribution per source, quota → `quota` reason and resumable run; `parts evidence gc`
- [ ] 6.2 `check`: stale-record warning, recompute error/warning by policy digest, current CONFLICT exits 1, verdict-only shape check; still network-free (AC-2.1 test)
- [ ] 6.3 `export bom`: current CONFLICT refuses regardless of flags; `--json` status and `asOf`

## 7. Spec and docs

- [ ] 7.1 SPEC.md: §3 `parts verify`, `parts evidence gc`; §7 the scoped network boundary; AC-23.1 (sources and credentials), AC-23.2 (lookup), AC-23.3 (facts), AC-23.4 (verdicts and status), AC-23.5 (pure function, `asOf`), AC-23.6 (evidence store), AC-23.7 (record and commit levels), AC-23.8 (`check` reads the record), AC-23.9 (export refusal), AC-23.10 (egress), AC-23.11 (secrets)
- [ ] 7.2 README and docs site: getting credentials per source, what each status means, why Mouser and Nexar are not supported, what is committed and what stays local
- [ ] 7.3 Manual verification log for the PR: real parts (a correct capacitor and resistor, one with a wrong voltage, one LCSC/MPN mismatch), then `--offline` showing identical records
- [ ] 7.4 `openspec validate add-part-verification`; `npm test`, typecheck, lint
