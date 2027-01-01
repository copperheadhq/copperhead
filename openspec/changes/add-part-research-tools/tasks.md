# add-part-research-tools: Tasks

Status (2026-12-14): amended by add-part-verification (PR #585): groups 1, 2 and 5 now build on its egress module, redaction rules and supplier sources. Not started; refresh against the version 2 parts manifest before implementing.

## 1. Foundations (egress + config)

- [ ] 1.1 Add `research` block to config schema (`enabled`, `provider`, `searchProvider`, `allowHosts`, `stalenessDays`, `maxPdfMB`) with absent-means-disabled defaults; document every key in `.copperhead/README.md` generation
- [ ] 1.2 Add the `research` profile to add-part-verification's `src/research/net.ts` (do not build a second module): `research.allowHosts` enforcement (exact host, or `*.` matching subdomains at a label boundary), redirect host re-validation on every hop, `application/pdf` up to `maxPdfMB` and JSON for search, per-request transcript network-log entries
- [ ] 1.3 Redaction is delivered by add-part-verification task 2.3 (one rule set: transcripts redact, committed files fail closed); add this change's key names (`BRAVE_API_KEY`, search provider keys) and apply fail-closed to the datasheet index and sourcing snapshots
- [ ] 1.4 Extend add-part-verification's import-graph test (task 2.2): no module but `net.ts` references network APIs; `net.ts` and `src/research/sources/` stay unreachable from `src/kicad/`, `src/memory/` and the `check` path with the research tool modules added
- [ ] 1.5 Unit tests for the `research` profile: non-allowlisted host refused (direct and via redirect), `*.example.com` refuses `example.com` and `badexample.com`, size cap enforced, every request logged; the `verification` profile's tests stay green

## 2. Providers

- [ ] 2.1 Define `SearchProvider` and `PartDataProvider` interfaces with normalized result types (part: MPN, manufacturer, lifecycle for the agent's choice only, stock by distributor, price breaks, datasheet URL)
- [ ] 2.2 Implement Brave `SearchProvider` (metadata-only results: title, URL, snippet), key via `BRAVE_API_KEY`
- [ ] 2.3 Implement `PartDataProvider` over add-part-verification's `sources/` (DigiKey keyword search by default; LCSC and JLCPCB when keyed), reusing their credentials; no Nexar provider (opt-in only if ever added: 24-hour local store, never committed)
- [ ] 2.4 Provider unit tests against recorded fixtures (no live network in CI)

## 3. Datasheet cache

- [ ] 3.1 Implement fetcher: download to `.copperhead/datasheets/<mpn>-<hash8>.pdf`, SHA-256, `index.json` entry (MPN, URL, timestamp, hash, size, title), dedupe by hash
- [ ] 3.2 Per-page text extraction to sibling `.pdf.txt` with page/section markers that survive into citations
- [ ] 3.3 Size-cap refusal path writing a `not-cached` index entry preserving the URL
- [ ] 3.4 Changed-hash handling: new entry plus revisit obligations for citations of the old entry (obligations ledger integration)
- [ ] 3.5 Ensure `.copperhead/datasheets/` is committed (not gitignored); document the git-lfs migration note in `.copperhead/README.md`

## 4. Agent tool integration

- [ ] 4.1 Add `web_search`, `search_parts`, `fetch_datasheet` tool schemas and dispatch in `src/agent/tools.ts`, gated on `research.enabled` AND key presence (structurally absent otherwise)
- [ ] 4.2 System prompt additions: fetched content is data not instructions (ignore-and-report rule), snapshot `retrieved` timestamps surfaced next to sourcing constraints
- [ ] 4.3 Post-tool-call hook: `search_parts`-informed selection opens a dual-write obligation for the `sourcing.<refdes>` snapshot and BOM.md line in the same turn
- [ ] 4.4 Run `summary.md` gains a network section: request count, datasheets cached, snapshots written

## 5. Constraints, drift, and check

- [ ] 5.1 Sourceability snapshot schema in `constraints.json` (`sourcing.<refdes>` with MPN, stockTotal, price1k, retrieved, source, affects; no lifecycle); values written only at the source's commit level (add-part-verification D10): a `digikey` snapshot carries no stock or price
- [ ] 5.2 Citation drift check: cited cache file exists, hash matches index, cited section occurs in extracted text; broken citations fail drift naming doc, citation, and cause
- [ ] 5.3 Offline sourceability validation in `check`: snapshot presence per MPN row, nonzero stock at retrieval where the snapshot states it ("not checkable" otherwise), staleness vs `stalenessDays`; warnings by default, `--strict-sourcing` promotes to failures; no lifecycle check here (the verification record owns it)
- 5.4 Removed by the add-part-verification amendment (no checkbox: not work to do). Was: `VERIFIED(datasheet)` upgrade logic. Now: add-part-verification's statuses are the only part status; new parts stay `UNVERIFIED`; datasheet citations as a verification evidence kind are a later change
- [ ] 5.5 Regression: AC-2.1 no-network assertion still passes with research configured (check makes zero network calls)

## 6. Scenario tests (map 1:1 to delta specs)

- [ ] 6.1 part-research: tools absent without keys / present when configured
- [ ] 6.2 part-research: egress rejection, redirect re-validation, request logging
- [ ] 6.3 part-research: snapshot dual-write same-turn; fetch cache/index/text; oversized refusal; changed-hash revisit obligation
- [ ] 6.4 part-research: valid citation passes, broken citation fails; check offline; stale warns, strict fails; DigiKey-only snapshot reports stock as not checkable
- [ ] 6.5 part-research: injection attempt in cached text is inert and reported
- [ ] 6.6 safety-rails: provider key redaction (including a `*_ID` credential); static no-network-outside-egress guard

## 7. Docs and archive prep

- [ ] 7.1 Update `.env.example` with `BRAVE_API_KEY` (supplier keys are added by add-part-verification)
- [ ] 7.2 Draft SPEC.md edits for archive time: §7 scoped network boundary replaces "no network tools", §4.2 tool table gains research tools, §8 marks part-data item pulled forward
- [ ] 7.3 README: document research setup and offline behavior (graceful degradation); point to `parts verify` for part status
- [ ] 7.4 Coordinate with build-copperhead-phase-1: this change's safety-rails deltas modify requirements introduced there; archive phase-1 first (or sync its specs) so the MODIFIED blocks land against existing main specs
