# add-pricing-checker: Tasks

Each group is one reviewable PR. Groups 1 and 2 need only `main`. Every PR updates SPEC.md and the AC-28.x criteria it implements. Tests, screenshots and CI use made-up prices and made-up pages, never stored copies of real shops.

## 0. Decide and measure

- [ ] 0.1 Agree with #696's author and reviewers that this is the one plan for the feature, and settle the open questions in design.md
- [ ] 0.2 Read the terms of each source (shop sites the finder returns often, Supplyframe, Octopart and Nexar, DigiKey, LCSC, TME, Farnell): automated reading, storing, committing, showing to a hosted model. Write the answers into design D6 and D11 before coding against a source
- [x] 0.3 Field trial with the finder of #653 and a throwaway reader: 20 real parts across ICs, connectors, passives and discretes. Result in design.md: 5 parts with two or more usable sellers, 9 with better instructions. That is fewer than half, so the aggregator API (group 4) comes before prices from websites (group 5)

## 1. Calculator and range (design D4, D8, D9; starts from #696's first slice; needs `main` only)

- [ ] 1.1 `src/costing/money.ts`: exact decimal amounts, half-up rounding to cents, conversion at a given rate, refusal of values it cannot represent
- [ ] 1.2 `src/costing/order.ts`: the offer model of design D15, tier search, minimum, multiple, cap, fee, merging of lines with one SKU, lowest and stock-covered cost, `rules-assumed`
- [ ] 1.3 `src/costing/range.ts` and `sellers.ts`: one cost per seller, bulk-only, outliers, brokers, low, typical and high, single-order totals
- [ ] 1.4 `src/costing/verdict.ts`: the results of design D10, compared at build scale
- [ ] 1.5 Tests: the verification table in design.md; the tier search agrees with a brute-force search over bounded random offers; the range does not depend on the order of its inputs
- [ ] 1.6 Import test: `src/costing/` reaches no file system, network, clock, provider or KiCad code

## 2. The question and the soft target (design D1 to D3; needs `main` only)

- [ ] 2.1 `src/costing/target.ts` and `src/config.ts`: read, validate and write `costTarget`, including a skip
- [ ] 2.2 `create --budget`, `--boards`, `--web-prices`, `--no-budget`, and the terminal questions with the brief's amount as a suggestion. The web question ships with group 5
- [ ] 2.3 Hold the target in memory and write it again after a rollback; test a stage 1 failure followed by a retry
- [ ] 2.4 The soft-target prompt section and the stage 1 instruction; test that prompts and tools are byte-identical without a target
- [ ] 2.5 `record_constraint` refuses cost and price keys during `create`, and `finish` rejects a refusal whose only blockers are about cost; test that AC-3.4 still holds with a target set
- [ ] 2.6 Tests: flag, stored, prompt and no-terminal order; skip; three bad answers; resume; a changed flag on resume

## 3. Offline estimate (design D5, D13 to D16; needs group 1 and #641)

- [ ] 3.1 `src/costing/demand.ts`: manifest to demand, with quantities, spares and reasons for unpriced lines
- [ ] 3.2 `src/commands/parts-cost.ts`: the report, `--sources`, `--json`, and the standalone `--demand` and `--offers` files
- [ ] 3.3 The cart differences of a single-order total
- [ ] 3.4 Tests: omitted connector, `dnp`, `noPart`, off-board, unverified and conflicting parts; exit codes; an empty directory; order files byte-identical
- [ ] 3.5 Document the command, the config key and the offers file format

## 4. Prices from an aggregator API (design D6, D11; needs group 3, 0.2, and an answer to open question 2)

- [ ] 4.1 Source permissions, and the full and shareable estimates; the private store outside the project for restricted responses and the full estimate. Tests: a restricted source leaves no price in prompts, transcripts or any file in the project; `read_file` and the search tool find none after a run; a cache directory inside the project, directly or through a link, stores nothing
- [ ] 4.2 The aggregator adapter (Nexar, if 0.2 allows it), with its responses in the private store, deleted after 24 hours, and a count of matched parts left
- [ ] 4.3 `parts cost --refresh`, sharing quotas with `parts verify`

## 5. Prices from websites (design D6 to D8, D11; needs group 3, #653 and 0.2)

- [ ] 5.1 The price finder: #653's session with the price instructions, distinct sellers, known pages first, LCSC always asked for, the list of sites not worth asking, priority order, `--price-limit`, three at once
- [ ] 5.2 `src/research/web/price-page.ts`: structured data with quantities, price tables, stated minimums and steps, the refusals of design D7, proof and replay
- [ ] 5.3 The LCSC site reader, reading only the list under the page's own product code, with a test that an unknown shape gives no price
- [ ] 5.4 Findchips and Octopart on the built-in denylist, with the reason
- [ ] 5.5 `src/research/rates.ts` and its `net.ts` profile with one fixed host
- [ ] 5.6 `parts cost --web` and `--offline`; the web question of `create`, naming the provider
- [ ] 5.7 Tests on made-up pages: near-miss part numbers, price with no quantity, prose price, two lists, tax included, bare `$`, reel-only, 403, robots refusal, reference-only prices, a zero price, a line total that does not match, another distributor's list, a minimum above the first price break, a second product with the same part number; a page that gives the finder instructions; byte-identical replay
- [ ] 5.8 Extend the import-graph test of #653 to the new modules
- [ ] 5.9 `copied-list` in `src/costing/sellers.ts`: two shops with one price list count as one seller

## 6. Prices from seller APIs (design D6, D11; needs 4.1 and #585's source modules)

- [ ] 6.1 `lcsc` and `jlcpcb` responses to offers
- [ ] 6.2 `digikey` responses to offers, kept in the private store. First settle with #585 that its own DigiKey evidence, stored inside the project, holds no prices

## 7. Cost check and revision (design D10, D12; needs groups 2 to 5, and from #641 the version 2 manifest's `category`, `specs` and alternates, the category registry and its comparator)

- [ ] 7.1 Run the check between part selection and the schematic scaffold; print the report and write the DECISIONS.md entry
- [ ] 7.2 `estimate_cost`, a read-only tool present only when there is a source the model may see
- [ ] 7.3 The revision run and its acceptance check in `finish`, with prices looked up for the new parts
- [ ] 7.4 Approval of a revision under `--interactive`, the result cache for resume, and the question when a run is still over
- [ ] 7.5 Tests with a scripted provider and finder: accepted swap, lower rating, a rating the replacement does not state, a rating under other test conditions, an original without its required specs, unlisted IC, changed refs, higher total, fewer sellers, out of turns, every site down, no terminal, resume, swap declined

## 8. Prove it

- [ ] 8.1 Update the create walkthrough, the CLI reference and the configuration reference, including that the target is committed and that web prices send part numbers to the model provider
- [ ] 8.2 Manual run in the create sandbox: skip, met, missed, one seller only and no source, with screenshots that use made-up prices
- [ ] 8.3 Repeat the trial of 0.3 with the finished code and copperhead's own user agent, and record the result in design.md
- [ ] 8.4 Live evaluation: the same three briefs with and without a target; compare cost, requirement violations and completed stages
