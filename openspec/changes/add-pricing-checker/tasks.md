# add-pricing-checker: Tasks

Each group is one reviewable PR. Groups 1 and 2 need only `main`. Every PR updates SPEC.md and the AC-28.x criteria it implements. Tests, screenshots and CI use made-up prices and made-up pages, never stored copies of real shops.

## 0. Decide and measure

- [ ] 0.1 Agree with #696's author and reviewers that this is the one plan for the feature, and settle the open questions in design.md
- [ ] 0.2 Read the terms of each source (shop sites the finder returns often, Supplyframe, Octopart and Nexar, DigiKey, LCSC, TME, Farnell): automated reading, storing, committing, showing to a hosted model. Write the answers into design D6 and D11 before coding against a source
- [ ] 0.3 Field trial with the finder of #653 and a throwaway reader: 20 real parts across ICs, connectors, passives and discretes. Record the sellers readable per part, the reasons for the rest, and the time and searches used. If fewer than half of the parts get two or more sellers, build 5.4 before group 4

## 1. Calculator and range (design D4, D8, D9; starts from #696's first slice; needs `main` only)

- [ ] 1.1 `src/costing/money.ts`: exact decimal amounts, half-up rounding to cents, conversion at a given rate, refusal of values it cannot represent
- [ ] 1.2 `src/costing/order.ts`: the offer model of design D15, tier search, minimum, multiple, cap, fee, merging of lines with one SKU, lowest and stock-covered cost, `rules-assumed`
- [ ] 1.3 `src/costing/range.ts` and `sellers.ts`: one cost per seller, bulk-only, outliers, brokers, low, typical and high, single-order totals
- [ ] 1.4 `src/costing/verdict.ts`: the results of design D10, compared at build scale
- [ ] 1.5 Tests: the verification table in design.md; the tier search agrees with a brute-force search over bounded random offers; the range does not depend on the order of its inputs
- [ ] 1.6 Import test: `src/costing/` reaches no file system, network, clock, provider or KiCad code

## 2. The question and the soft target (design D1 to D3; needs `main` only)

- [ ] 2.1 `src/costing/target.ts` and `src/config.ts`: read, validate and write `costTarget`, including a skip
- [ ] 2.2 `create --budget`, `--boards`, `--web-prices`, `--no-budget`, and the terminal questions with the brief's amount as a suggestion. The web question ships with group 4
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

## 4. Prices from websites (design D6 to D8, D11; needs #653, 0.2 and 0.3)

- [ ] 4.1 The price finder: #653's session with the price instructions, distinct sellers, known pages first, priority order, `--price-limit`, three at once
- [ ] 4.2 `src/research/web/price-page.ts`: structured data with quantities, price tables, the refusals of design D7, proof and replay
- [ ] 4.3 The LCSC site reader, with a test that an unknown shape gives no price
- [ ] 4.4 Findchips and Octopart on the built-in denylist, with the reason
- [ ] 4.5 `src/research/rates.ts` and its `net.ts` profile with one fixed host
- [ ] 4.6 `parts cost --web` and `--offline`; the web question of `create`, naming the provider
- [ ] 4.7 Tests on made-up pages: near-miss part numbers, price with no quantity, prose price, two lists, tax included, bare `$`, reel-only, 403, robots refusal; a page that gives the finder instructions; byte-identical replay
- [ ] 4.8 Extend the import-graph test of #653 to the new modules

## 5. Prices from APIs (design D6, D11; needs 0.2, and #585's source modules for 5.2 and 5.3)

- [ ] 5.1 Source permissions, and the full and shareable estimates; test that a restricted source leaves no price in prompts, transcripts or tracked files
- [ ] 5.2 `lcsc` and `jlcpcb` responses to offers
- [ ] 5.3 `digikey` responses to offers
- [ ] 5.4 The aggregator adapter (Nexar, if 0.2 allows it), with a cache that deletes itself after 24 hours and a count of matched parts left
- [ ] 5.5 `parts cost --refresh`, sharing quotas with `parts verify`

## 6. Cost check and revision (design D10, D12; needs groups 2 to 4)

- [ ] 6.1 Run the check between part selection and the schematic scaffold; print the report and write the DECISIONS.md entry
- [ ] 6.2 `estimate_cost`, a read-only tool present only when there is a source the model may see
- [ ] 6.3 The revision run and its acceptance check in `finish`, with prices looked up for the new parts
- [ ] 6.4 Approval of a revision under `--interactive`, the result cache for resume, and the question when a run is still over
- [ ] 6.5 Tests with a scripted provider and finder: accepted swap, lower rating, unlisted IC, changed refs, higher total, fewer sellers, out of turns, every site down, no terminal, resume, swap declined

## 7. Prove it

- [ ] 7.1 Update the create walkthrough, the CLI reference and the configuration reference, including that the target is committed and that web prices send part numbers to the model provider
- [ ] 7.2 Manual run in the create sandbox: skip, met, missed, one seller only and no source, with screenshots that use made-up prices
- [ ] 7.3 Repeat the trial of 0.3 with the finished code, and record the result in design.md
- [ ] 7.4 Live evaluation: the same three briefs with and without a target; compare cost, requirement violations and completed stages
