# add-part-verification: Tasks

Status (2026-12-09): planned, not started. Depends on add-structured-part-specs groups 5–8 and 10 (components, registry rules, comparator, MPN keys, manufacturer table, canonical hash).

## 1. Spikes and prerequisites

- [ ] 1.1 Spike: jlcparts snapshot as a keyless source. Find a published artifact readable without a SQLite or zip dependency on Node 20, and its data terms; record the outcome in design.md (adopt as source `jlcparts`, or close the open question)
- [ ] 1.2 Capture one recorded response per supported source (lcsc, jlcpcb, digikey, lcsc-web) with credentials removed, as test fixtures under `test/fixtures/verify/`; confirm field names used in the mapping tables against them
- [x] 1.3 Amend add-part-research-tools (design D1, D3, D7, D8, D9, tasks, and its part-research and safety-rails deltas) to state that the egress module and secret redaction land in this change, drop Nexar as the default and `VERIFIED(datasheet)`, and move lifecycle verdicts to the verification record (done in the planning PR, #585)

## 2. Boundary and secrets (D13, D14)

- [ ] 2.1 `src/research/net.ts` with named profiles (shared rules: HTTPS, private-address refusal, timeouts, streamed cap, retry; the research profile is add-part-research-tools task 1.2) and the `verification` profile: fixed host allowlist per source, `redirect: "manual"` refusal, private-address refusal after lookup, `AbortSignal.timeout`, streamed 5 MiB cap, JSON content-type check, per-source concurrency 1 and token bucket, retry through `util/retry.ts` with `Retry-After`, injected clock and RNG; tests against a local `http.createServer` (not-found, 429 with `Retry-After`, 5xx, timeout, oversized body, redirect, wrong content type)
- [ ] 2.2 Reachability test: walk the import graph; fail if `net.ts` or `src/research/sources/` is reachable from `src/kicad/`, `src/memory/`, `check`, `export` or the other `parts` commands (they may import `record.ts` and `maps/`); existing no-fetch guards stay green
- [ ] 2.3 `redact.ts`, the one rule set shared with add-part-research-tools: `sk-` and token patterns, values of `*_KEY`/`*_SECRET`/`*_TOKEN` env vars, literal values of every configured credential (including `*_ID` names); transcripts and summaries redact and continue, evidence, index, record and committed files fail closed; tests with a secret echoed in a body, a URL and a header, and `DIGIKEY_CLIENT_ID` in a transcript

## 3. Evidence and record (D5, D9, D10)

- [ ] 3.1 `src/research/evidence.ts`: content-addressed object store (temp + rename, skip if present), `index.jsonl`, allowlisted headers and query parameters, non-2xx stored, `--max-age` reuse, `gc`; `.copperhead/evidence/` added to the `.gitignore` template and to `init`
- [ ] 3.2 JSON Pointer resolve (RFC 6901) and key-selector resolve with exactly-one rule; duplicate-key JSON refusal; tests for escaping, out-of-range, zero and two selector matches
- [ ] 3.3 `src/research/record.ts`: pretty-printed writer (fixed key order, component id order, alternates after their component) and reader for `docs/parts.verification.json`, hash over the RFC 8785 form (test: re-verifying one part changes only lines inside its record), `inputDigest` over the resolved fields the verdicts read (tests: rationale, group, dnp, verified and an added ref keep it; value, MPN, a spec, a supplier number and the footprint case change it), per-source commit level (facts vs verdicts-only), recompute-from-facts

## 4. Sources and mapping (D2, D3, D4)

- [ ] 4.1 `sources/lcsc.ts` (signed query), `sources/jlcpcb.ts` (`JOP` HMAC header, batching ≤ 1000), `sources/digikey.ts` (client-credentials token in memory, `productdetails` by DigiKey number or MPN, `manufacturerId` narrowing, locale headers pinned), `sources/lcsc-web.ts` (opt-in, unofficial label); each declares capabilities and commit level
- [ ] 4.2 `maps/*.ts`: per-source, per-category parameter → registry field tables, lifecycle word table, package string → EIA chip case table (LCSC `0603`, DigiKey `0603 (1608 Metric)`; anything else unreadable), versioned; table-driven test that every required registry field of every category has a mapping in one or more supported sources, or is listed as `not-stated` by design
- [ ] 4.3 Lookup policy: supplier number first, MPN + canonical manufacturer fallback, `not-found`/`ambiguous`, packaging variants as one candidate

## 5. Verdicts, partial runs and acceptances (D6, D7, D8, D12, D16, D17)

- [ ] 5.1 `src/research/verify.ts`: facts → registry comparator → per-field, per-source verdicts → part status with reasons; LCSC-MPN cross-check; alternates; `dnp` verified, `noPart` skipped; package compared only when the add-structured-part-specs case derivation yields a case, otherwise `not-comparable` and not required for VERIFIED (D6); tests: an LQFP-48 IC matching by MPN and manufacturer is VERIFIED, a 0603 capacitor reported as 0805 is CONFLICT
- [ ] 5.2 Policy object (version + digest over registry rules, unit, manufacturer and mapping tables); `asOf` from the injected clock; lint rule against `Date.now()`/`new Date()` outside the clock module; lifecycle staleness
- [ ] 5.3 Determinism tests: online-then-offline records byte-identical (offline reuses the recorded `asOf`); offline replay with no credentials set; a lookup that succeeds after 429 retries records the same facts and verdicts as one that succeeds at once; tampered object → `evidence-mismatch`; missing object → `evidence-missing`; no credentials → no VERIFIED; sources disagreeing → CONFLICT; unknown never counts as match
- [ ] 5.4 Partial-run merge in `record.ts` (D16): unchecked components byte-identical; per (component, source) replace only on a final response, keep on quota/network/5xx or not asked; drop all earlier facts when the input digest changed; recompute with the run's `asOf`; tests: `--source jlcpcb` rerun keeps a digikey CONFLICT, `parts verify R3` leaves C5 byte-identical
- [ ] 5.5 Acceptances (D17): `factDigest` over canonical `{source, field, raw}`; match by `(component, alternate, field, source)` with equal input and fact digests; accepted mismatch excluded from CONFLICT and never counted as a match; an accepted `obsolete` lifecycle excluded from CONFLICT; lapsed acceptances reported and kept; tests: accepted catalog error not CONFLICT, accepted obsolete part not CONFLICT, changed value lapses, changed verification input lapses, reworded rationale does not

## 6. Commands (D1, D11, D15, D17)

- [ ] 6.1 `parts verify` options, exit codes, `--json`, attribution per source, quota → `quota` reason and resumable run, kept and dropped sources named; `parts evidence gc`; `parts accept` (offline, non-empty reason, refuses `mpn`/`manufacturer` and a field with no current mismatch or obsolete lifecycle, exit 2)
- [ ] 6.2 `check`: stale-record warning, recompute error/warning by policy digest, status and reasons recomputed by D7 (alternates included) and a differing stored status is an error, current computed CONFLICT exits 1, a record older than `lifecycleMaxAgeDays` relative to today warns without changing the exit code, verdict-only shape check (cites a lookup of its source; reported as not recomputable, never as differing); tests: status edited CONFLICT→VERIFIED exits 1, DigiKey-only VERIFIED record on a fresh clone exits 0, accepted mismatches listed and not failing, lapsed acceptance (fact digest recomputed from committed `raw`) counts again; still network-free (AC-2.1 test)
- [ ] 6.3 `export bom`: a current computed VERIFIED counts as verified (tests: `verified: false` with a VERIFIED record is ordered, a stale one is not); the old-record warning in `--json`; current computed CONFLICT refuses regardless of flags, whatever the stored `status` says; accepted mismatch does not refuse and is listed in `--json`; `--json` status and `asOf`

## 7. Spec and docs

- [ ] 7.1 SPEC.md: §3 `parts verify`, `parts accept`, `parts evidence gc`; §7 the scoped network boundary (one egress module with profiles, shared with add-part-research-tools); AC-25.1 (sources and credentials), AC-25.2 (lookup), AC-25.3 (facts), AC-25.4 (verdicts and status, LCSC/MPN cross-check and alternates, package only where the footprint determines it), AC-25.5 (pure function, `asOf`, offline replay without credentials), AC-25.6 (evidence store), AC-25.7 (record, commit levels, pretty-printed file with canonical hash), AC-25.8 (`check` reads the record, verdict-only shape check, old-record warning), AC-25.9 (export refusal; accepted mismatch does not refuse), AC-25.10 (egress profiles, verification profile, unreachability from offline paths), AC-25.11 (secrets: persistence, redact or refuse), AC-25.12 (partial runs), AC-25.13 (`parts accept` and acceptances), AC-25.14 (status recomputed, never trusted); every scenario of the delta specs maps to one of these
- [ ] 7.2 README and docs site: getting credentials per source, what each status means, when and how to `parts accept` a catalog error, why Mouser and Nexar are not supported, what is committed and what stays local
- [ ] 7.3 Manual verification log for the PR: real parts (a correct capacitor and resistor, one with a wrong voltage, one LCSC/MPN mismatch), then `--offline` showing identical records
- [ ] 7.4 `openspec validate add-part-verification`; `npm test`, typecheck, lint
