# add-part-research-tools: Tasks

Status (2026-12-17): rewritten after add-part-verification (PR #585). Not started. Depends on add-part-verification (egress module and profiles, secret rules, supplier sources, evidence store, finder session, record format, jlcparts spike) and add-structured-part-specs (version 2 manifest, component ids); start after both are merged.

## 1. Prerequisites and spikes

- [ ] 1.1 Read the outcome of add-part-verification task 1.1 (jlcparts spike); record in design.md D3/D10 which keyless catalog is supported, its download format and whether its values may be committed
- [ ] 1.2 Check jlcsearch's terms and response shape; record fixtures under `test/fixtures/research/` with credentials removed
- [ ] 1.3 Spike: provider-native PDF reading (Anthropic and OpenAI document input in a tool result, Claude Code `Read` on a PDF); record whether a `view_datasheet_pages` tool is worth adding (design D7)

## 2. Config and egress

- [ ] 2.1 `research` config block: `enabled`, `catalog`, `search`, `allowHosts`, `commitDatasheets`, `maxPdfMB`, `maxSearches`, `maxDatasheets`, `stalenessDays`; absent means disabled; documented in the generated `.copperhead/README.md`
- [ ] 2.2 `research` profile in `src/research/net.ts`: fixed catalog and search hosts, `allowHosts` matching (exact or `*.` at a label boundary), same-run supplier `datasheetUrl` hosts, redirects up to 3 hops re-checked, JSON or sniffed PDF, budgets, network log; tests against a local server (refused host direct and via redirect, `*.example.com` refuses `example.com` and `badexample.com`, PDF sniffing, oversized body, budget exhausted)
- [ ] 2.3 Add `BRAVE_API_KEY` to the shared secret rules (add-part-verification task 2.3); fail-closed scan on `docs/datasheets.json`, `docs/parts.citations.json` and sourcing snapshots
- [ ] 2.4 Extend the import-graph test: the research tool modules, `catalog.ts`, `search-session.ts` and `datasheets.ts` are unreachable from `src/kicad/`, `src/memory/` and the `check` and `export` paths; `citations.ts` (offline) may be reached

## 3. Tools

- [ ] 3.1 `search_parts`: keyless catalog client (`catalog.ts`), then add-part-verification's keyed sources; normalised candidates with LCSC number and basic/extended; unofficial label; recorded-fixture tests
- [ ] 3.2 `web_search`: isolated search session per provider (`search-session.ts`) on the finder session's setup; schema `{results: [{title, url, snippet}]}` with one correction turn; Brave fallback through the `research` profile; provider named on every search; tests that the session has no copperhead tools and an empty working directory
- [ ] 3.3 `fetch_datasheet`: content-addressed cache, per-page text with a pure-JS extractor, `docs/datasheets.json` written in fixed order, `cached: false` over the size cap, same-bytes no-op, new entry on changed bytes
- [ ] 3.4 Gating in `src/agent/tools.ts`: each tool present only when its backend is usable (design D2); with research off, the tool list and stage prompts are byte-identical to today (snapshot test)
- [ ] 3.5 Revisit obligation when a cited datasheet is superseded (ledger integration)

## 4. Citations and evidence

- [ ] 4.1 `citations.ts`: citation shape and normalisation shared with the datasheet pinout check (PR #589); structured `source` in `constraints.json`; `docs/parts.citations.json` reader and writer
- [ ] 4.2 `check`: citation states of design D8 (dangling, not checkable, hash mismatch, quote not on page, superseded, valid), offline; AC-2.1 no-network test with research configured
- [ ] 4.3 `parts verify` source `datasheet` (design D9): lookups, `text-quote` facts read through `units.ts` and the label table, advisory tier; tests that a datasheet match never makes VERIFIED and a mismatch refuses the export until accepted
- [ ] 4.4 `copperhead datasheets fetch [ids…]`: refill the cache from the index, re-check hashes

## 5. Sourcing snapshots

- [ ] 5.1 `sourcing.<component>` in `constraints.json` at each source's commit level; no lifecycle; dual-write obligation in the same turn
- [ ] 5.2 `check` sourcing rules: presence per orderable component, nonzero stock where stated, staleness; warnings by default, `--strict-sourcing` errors

## 6. Stage 3

- [ ] 6.1 Stage-3 prompt lines when `search_parts` is present (design D12); none otherwise

## 7. Scenario tests and docs

- [ ] 7.1 One test per scenario in `specs/part-research`, `specs/safety-rails`, `specs/part-verification` and `specs/create-pipeline`
- [ ] 7.2 SPEC.md at archive: §4.2 tool table (three research tools), §3 `datasheets fetch`, §2.6 manifest `requirements` (rails, assembly) and the build-readiness check, §7 the `research` profile and search session, §8 roadmap item pulled forward, AC-27.1 (gating), AC-27.2 (`search_parts`), AC-27.3 (`web_search` session), AC-27.4 (datasheet cache and index), AC-27.5 (citation check), AC-27.6 (datasheet evidence tier), AC-27.7 (sourcing snapshots), AC-27.8 (egress and budgets)
- [ ] 7.3 README and docs site: enabling research, which tools appear with which keys, what is committed and what stays local, why PDFs are not committed by default
- [ ] 7.4 `.env.example`: `BRAVE_API_KEY` (optional)
- [ ] 7.5 `openspec validate add-part-research-tools`; `npm test`, typecheck, lint

## 8. Build readiness (design D14 to D21, amended 2026-12-25)

- [ ] 8.1 `src/research/readiness.ts`: one offline function, manifest + symbols + footprints + evidence → findings with ref, rule, severity, detail and evidence; "not checked" with a reason for every rule that cannot run; import-graph test that it reaches no network code
- [ ] 8.2 `src/research/package.ts`: footprint-name and supplier-package parsers to `{pins, body, pitch, exposedPad, mounting}`, a table of named outlines, the D15 rules; fixtures from the #573 run (SHTC3, MCP73831, TPS63900) and the KiCad naming convention
- [ ] 8.3 Pinout evidence rule (D16): read `ki_fp_filters`, `extends`, project-local libraries and uncovered pads; require #589's pinout record; tests per condition, including `BSS138` and `USBLC6-2SC6` from #635
- [ ] 8.4 Rails and ratings (D17): `requirements.rails`, component `rails`, capacitor margin, diode/MOSFET/TVS rules, IC supply range and absolute maximum; stage-4 rule mapping nets to rails
- [ ] 8.5 Temperature (D18): require `requirements.tempRange` and every orderable part's `tempRange` with research on; backing from supplier facts or `tempRange` citations; refuse storage, soldering and junction quotes; `tempRangeConditions`
- [ ] 8.6 Assembler (D19): LCSC number, catalog and assemblable, stock, verification record; part snapshot gains `package`, `pins`, `mounting`, `jlcAssembly`, `tempRange` at each source's commit level
- [ ] 8.7 Wiring: `draft_bom` (stage 3 cannot complete on an error), `draft_schematic` and `check` (exit 1), `export bom` (supplier package mismatch refused), `parts accept --readiness`, `parts check` output; byte-identical behaviour with research off (snapshot test)
- [ ] 8.8 Show the temperature range: "Temp range" column in the version 2 BOM.md render, and each part's range and source in `parts check` (coordinate with add-structured-part-specs)
- [ ] 8.9 Coordinate with add-part-verification: its D6 compares IC packages through `package.ts` geometry, so `parts verify` and the readiness check agree
- [ ] 8.10 Coordinate with add-structured-part-specs: registry fields `supplyMin`, `supplyMax`, `absMaxSupply` for ICs, and the `requirements` keys of the docs-memory delta
- [ ] 8.11 Coordinate with #589: the pinout record shape and check are shared (D16), and #589 targets the version 2 manifest
- [ ] 8.12 Field check: rerun the `create` briefs behind #196, #325, #573 and #635 with research on and record which findings stage 3 now raises
