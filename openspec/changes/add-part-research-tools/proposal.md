# add-part-research-tools: Proposal

> **Status (2026-12-17):** rewritten to cover what is left after add-part-verification (PR #585). That change builds the egress module (`src/research/net.ts`), the shared secret rules, the supplier sources, the evidence store, the web finder and checker, and owns every part status and lifecycle verdict. This change keeps only what happens *while the agent chooses parts*: searching the catalog, searching the web, fetching and citing datasheets, and turning those citations into checkable evidence. Earlier drafts (Brave-only search, DigiKey by default, Nexar, a committed PDF cache, a `VERIFIED(datasheet)` flag) are superseded; the design records why. Not started.

## Why

`parts verify` (add-part-verification) checks a part *after* it is chosen. Nothing yet helps the agent choose well in the first place. In `create` stage 3 and in `do`, the agent still picks parts from trained knowledge: it cannot see whether a part is stocked at JLCPCB (the assembler the pipeline targets: stage 6 and `export bom` emit the JLCPCB file, and #535 is the cost of a wrong LCSC number), whether it is a basic or extended part, or what its datasheet actually says. Every claim it writes in a constraint's `source` names a datasheet nobody fetched, and nothing checks that the cited text exists (#232).

Research done for this rewrite (2026-12-17) also changed the plan's assumptions:

- Every LLM provider copperhead supports except `cursor` and local models now has its own web search, with domain filters and citations. copperhead turns all of it off today. A separate search key is no longer the only way to search, and PR #585 already uses the provider's search for its web check.
- Committing vendor datasheet PDFs is not safe by default: manufacturer terms often forbid redistribution (for example TI's notice and ST's site terms), and no commercial EDA tool surveyed commits raw datasheets to user repos.
- A keyless JLCPCB/LCSC catalog exists (the jlcparts snapshot, and the community jlcsearch API), so part search need not wait for a DigiKey key, and gives LCSC numbers, which DigiKey does not.

## What Changes

- **`search_parts`** (agent tool, `create` stage 3 and `do`): searches the JLCPCB/LCSC catalog by MPN, keyword or parameters and returns candidates with MPN, manufacturer, package, LCSC number, basic/extended, stock, price breaks and datasheet URL. Sources: the keyless catalog (behind add-part-verification's jlcparts spike, opt-in until its terms are known), then the keyed `lcsc`, `jlcpcb` and `digikey` sources add-part-verification builds. Results guide the choice; they are never a verdict.
- **`web_search`** (agent tool): returns metadata only (title, URL, snippet). Backed by the configured provider's own search in an isolated one-shot session (the same plumbing as add-part-verification's finder), or by Brave Search through the `research` egress profile when the provider has none. Absent when neither is available.
- **`fetch_datasheet`** (agent tool): downloads a datasheet PDF through the `research` profile into a **local, gitignored** cache with its extracted text; a **committed** index (`docs/datasheets.json`) records URL, hashes, title, MPN and retrieval date. Committing the PDFs themselves is an explicit opt-in.
- **Checkable citations for any constraint** (#232): a constraint or doc claim citing a datasheet names the index entry, page and a verbatim quote; `check` proves the quote is on that page of the cached text, offline. On a fresh clone without the cache, a citation is reported "not checkable", never passed or failed.
- **Datasheet citations become verification evidence**: `parts verify` reads the citations the agent recorded for a component's specs (`docs/parts.citations.json`) as lookups with `source: "datasheet"`, using the `text-quote` locator and the advisory tier add-part-verification defines for web evidence: a datasheet mismatch can stop an order; a datasheet match never passes one. The datasheet pinout check (PR #589) uses the same citation shape.
- **Sourcing snapshots** (stock and price only, at each source's commit level) and their offline `check`, as amended by add-part-verification, keyed by component id for the version 2 manifest.
- **Stage 3 prompt**: when `search_parts` is present, prefer in-stock JLCPCB parts (basic before extended) for JLCPCB assembly and record the LCSC number in the manifest's `suppliers`. With research off, stage 3 is unchanged.
- **Build readiness at stage 3** (amended 2026-12-25): with research enabled, `draft_bom` runs an offline check over the manifest, footprints and committed evidence, and stage 3 completes only when it passes. It refuses a footprint whose geometry is not the part's real package (pins, body, pitch), an active part with an untrusted symbol/footprint pairing and no cited pinout, a part rated below the rail it sits on or an IC whose supply range does not cover it, a part whose operating temperature range is unstated, unproven or narrower than the board's, and, for JLCPCB assembly, a part with no LCSC number, not assemblable or out of stock. `check` re-runs it on the schematic's nets, and `export bom` refuses a supplier package mismatch. These are the failures `create` runs keep hitting at stages 4 to 6 or at ordering.

Why the amendment: run reports and issues show parts that were wrong at selection and found only later: footprints that are not the real package (#573), derived symbols carrying another part's footprint (#635), pads with no pin (#325), and parts missing at the assembler (#535). By then the BOM is doc-truth and a substitution is a redesign (#133, #196).

## Capabilities

### New Capabilities

- `part-research`: the three research tools, their gating and budgets, the search session, the datasheet cache and index, citations and their offline check, sourcing snapshots.

### Modified Capabilities

- `safety-rails`: the scoped network boundary names the `research` profile and the isolated search session; secret hygiene uses the shared rule set (unchanged from the add-part-verification amendment).
- `part-verification`: datasheet citations as an advisory evidence kind.
- `create-pipeline`: the stage-3 prompt uses `search_parts` when present, and with research enabled stage 3 completes only when the build-readiness check passes.
- `docs-memory`: the manifest's `requirements` gains `rails` and `assembly`, components name the rails they touch, and the board's temperature range and every part's backed range are required with research enabled.
- `supplier-bom-export`: a supplier package mismatch refuses the part.

## Impact

- **Code**: `src/research/` gains `tools.ts` (the three tools), `catalog.ts` (keyless catalog client), `search-session.ts` (provider search, reusing the finder's session setup), `datasheets.ts` (fetch, extract, index, cache), `citations.ts` (offline citation check, shared with the pinout check); a `research` profile in `net.ts`; `src/agent/tools.ts` registers the tools; `src/commands/check.ts` gains the citation and sourcing checks (offline modules only); `src/commands/create.ts` stage-3 prompt line. The build-readiness check adds `src/research/readiness.ts` and `src/research/package.ts` (both offline, reachable from `draft_bom` and `check`).
- **Config**: `.copperhead/config.json` gains a `research` block (`enabled`, `catalog`, `search`, `allowHosts`, `commitDatasheets`, `maxPdfMB`, budgets, `stalenessDays`).
- **Repo layout**: `docs/datasheets.json` and `docs/parts.citations.json` (committed); `.copperhead/datasheets/` (gitignored unless `commitDatasheets`).
- **Depends on**: add-part-verification (egress module, profiles, secrets, sources, evidence store, finder session, record format, jlcparts spike) and add-structured-part-specs (version 2 manifest, component ids). Implementation starts after both are merged.
- **Not in scope**: part status and lifecycle (add-part-verification); importing symbols and footprints by LCSC number (PR #626, issue #238); price-optimised BOMs; ordering.
- **Unchanged contracts**: `check`, `export` and the other `parts` commands stay LLM-free and network-free (AC-2.1); edit tools stay spec-gated; research tools are read-only except the datasheet cache and index.
- **Specs**: SPEC.md §4.2 tool table, §7 safety rails, §8 roadmap item, new AC-27.x, all at archive time.
