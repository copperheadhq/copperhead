# add-pricing-checker: Tasks

Each group is one reviewable PR. Groups 1 and 2 need only `main`. Every PR updates SPEC.md and the AC-28.x criteria it implements, and uses made-up prices in tests, screenshots and CI.

## 0. Decide

- [ ] 0.1 Agree with #696's author and reviewers that this is the one plan for the feature, and settle the open questions in design.md

## 1. Calculator (design D4; #696's first slice; needs `main` only)

- [ ] 1.1 `src/costing/money.ts`: exact decimal amounts, half-up rounding to cents, and refusal of values it cannot represent
- [ ] 1.2 `src/costing/estimate.ts`: the versioned demand and offers of design D12, offer validation, tier search, minimum, multiple, cap, fee, merging of lines with one SKU, lowest and stock-covered cost
- [ ] 1.3 `src/costing/verdict.ts`: `no-target`, `within`, `near`, `over`, `unknown`, compared at build scale
- [ ] 1.4 Tests: buy-up wins and loses, multiples that skip a tier, cap below the need, ties, zero and unknown stock, stale and future offers, wrong currency; the tier search agrees with a brute-force search over bounded random offers
- [ ] 1.5 Import test: `src/costing/` reaches no file system, network, clock, provider or KiCad code

## 2. The question and the soft target (design D1 to D3; needs `main` only)

- [ ] 2.1 `src/costing/target.ts` and `src/config.ts`: read, validate and write `costTarget`, including a skip
- [ ] 2.2 `create --budget`, `--boards`, `--no-budget`, and the terminal question with the brief's dollar amount as a suggestion
- [ ] 2.3 Hold the target in memory and write it again after a rollback; test a stage 1 failure followed by a retry
- [ ] 2.4 The soft-target prompt section and the stage 1 instruction; test that prompts and tools are byte-identical without a target
- [ ] 2.5 `record_constraint` refuses cost and price keys during `create`, and `finish` rejects a refusal whose only blockers are about cost; test that AC-3.4 still holds with a target set
- [ ] 2.6 Tests: flag, stored, prompt and no-terminal order; skip; three bad answers; resume; a changed flag on resume

## 3. Offline estimate (design D5, D6, D10 to D13; needs group 1 and #641)

- [ ] 3.1 `src/costing/demand.ts`: manifest to demand, with reasons for unpriced lines and the quantity rule of each basis
- [ ] 3.2 `src/commands/parts-cost.ts`: the report, `--json`, and the standalone `--demand` and `--offers` files
- [ ] 3.3 `--compare` across suppliers, and the cart differences of a distributor basis
- [ ] 3.4 Tests: omitted connector, `dnp`, `noPart`, off-board, unverified and conflicting parts; exit codes; an empty directory; order files byte-identical
- [ ] 3.5 Document the command, the config key and the offers file format

## 4. Live prices (design D6, D8; needs the supplier sources of #585)

- [ ] 4.1 Confirm for each source what its terms allow: storing, committing, and showing prices to a hosted model. Write the answers into design D8 before coding
- [ ] 4.2 Measure how many lines of three real BOMs can be priced with full order rules, and record the result in this change
- [ ] 4.3 `src/research/prices.ts`: responses to offers for `jlcpcb` and `lcsc`, then `digikey`, with recorded-shape fixtures holding made-up values
- [ ] 4.4 `parts cost --refresh`, sharing the quota and the evidence store
- [ ] 4.5 Extend the import-graph test, and test that a restricted source leaves no price in prompts, transcripts or tracked files

## 5. Cost check and revision (design D7, D9; needs groups 2 to 4)

- [ ] 5.1 Run the check between part selection and the schematic scaffold; print the report and write the DECISIONS.md entry
- [ ] 5.2 `estimate_cost`, a read-only tool present only when the basis may be shown to the model
- [ ] 5.3 The revision run and its acceptance check in `finish`
- [ ] 5.4 Approval of a revision under `--interactive`, the result cache for resume, and the question when a run is still over
- [ ] 5.5 Tests with a scripted provider: accepted swap, lower rating, unlisted IC, changed refs, higher total, out of turns, supplier down, no terminal, resume, swap declined

## 6. Prove it

- [ ] 6.1 Update the create walkthrough, the CLI reference and the configuration reference, including that the target is committed
- [ ] 6.2 Manual run in the create sandbox: skip, met, missed and no credentials, with screenshots that use made-up prices
- [ ] 6.3 Live evaluation: the same three briefs with and without a target; compare cost, requirement violations and completed stages
