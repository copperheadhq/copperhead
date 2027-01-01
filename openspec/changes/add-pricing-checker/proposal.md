# add-pricing-checker: Proposal

## Why

`copperhead create` picks every part of a board without knowing what the user wants to spend. The user learns the parts cost after the schematic and layout exist, when changing a part means redoing both. Nothing asks for a budget, nothing estimates the BOM, and the one place a budget can be written today (`budgets` in `.copperhead/config.json`) is the wrong one: those keys reach the agent as hard constraints, so a price would make it refuse a design instead of looking for a cheaper part.

This change asks for a parts budget at the start, steers part selection toward it, and estimates the finished BOM while parts can still be swapped cheaply. The budget is a target. Copperhead tries to meet it and says plainly when it did not, but it never stops a run over cost and never gives up a rating, a requirement or a verified part number to save money.

One website's price is not an answer either. The same part costs different amounts at different sellers and quantities, and a single figure hides that. So the estimate is a range across several websites, using the web check of [#653](https://github.com/copperheadhq/copperhead/pull/653) to find the pages. No supplier key is needed to start, but a dependable range needs an aggregator's key.

This builds on the costing plan in [#696](https://github.com/copperheadhq/copperhead/pull/696) and the discussion on [#585](https://github.com/copperheadhq/copperhead/pull/585#issuecomment-7797932344). The order calculation, the worked examples and the standalone use are that plan's. It is proposed as the one plan for the feature. [design.md](design.md#relation-to-696) lists what is kept and what differs.

## What Changes

- **`create` asks for a budget first.** In a terminal it asks for a target parts cost per board, the number of boards, and whether to look up prices on the web, before stage 1. Enter skips it. `--budget`, `--boards`, `--web-prices` and `--no-budget` answer without a prompt, and a run with no terminal never waits for one. A resumed run does not ask again.
- **The target is soft, by construction.** It is stored as `costTarget` in the config, never in `budgets` and never in the constraint registry. The agent sees it in its own prompt section with a fixed order of priorities, in which cost comes last.
- **Prices from several websites.** A model with web search finds product pages for the exact part at different sellers. It returns links only. Code downloads each page, proves it is about that part, and reads the price breaks itself. Seller and aggregator APIs add more sellers when their keys are set.
- **A range, not one price.** Each line and the whole BOM get a low, a typical and a high cost, with the number of sellers behind them. Reel-only offers, outliers, brokers and copied price lists are listed but do not stretch the range. One seller is shown as one seller, never as a range.
- **Other currencies are converted** at a dated public reference rate, because many sites answer in the visitor's currency.
- **A cost check after part selection**, before any schematic exists. The typical total is compared with the target: `within`, `likely`, `near`, `over` or `unknown`, with every unpriced line named.
- **One bounded cost revision when the estimate is over.** The agent gets the lines that cost the most and one attempt to lower them. Code accepts the result only if every requirement still holds and the typical total went down. Otherwise the original selection stays. Either way the run continues.
- **`copperhead parts cost`**: the same estimate on demand. It makes no request unless asked with `--web` or `--refresh`, and it also works outside a project on supplied files.
- **Each source says what may be done with its prices**: whether they may be committed, and whether a model may see them.

### What the web can and cannot give

A field trial ran the finder of #653 on 20 real parts. With the first instructions, 5 parts got two or more sellers. With instructions that skip sites known to refuse, 9 did, not counting copied price lists and sellers with large minimum orders. No other large distributor than LCSC gave a price, and nearly all refused every page. LCSC was read for 18 parts and was the only usable seller for 7. The sites that do show many sellers, Findchips and Octopart, restrict automated access in their terms.

That is below the mark set for the trial, which was half of the parts. So the aggregator's API is built before prices from websites. Without a key, the estimate is mostly a single-seller one and says so. [design.md](design.md#field-trial-on-20-parts) has the results.

## Capabilities

### New Capabilities

- `parts-pricing`: finding and reading prices, order quantities, ranges, currencies and coverage.
- `cost-target`: asking for the budget, storing it, steering by it, the cost check and the cost revision.

### Modified Capabilities

- `cli-surface`: `create --budget`, `--boards`, `--web-prices` and `--no-budget`; `parts cost`.
- `safety-rails`: the network boundary admits price lookups and the exchange-rate feed; where restricted prices may appear.

## Impact

- **Code**: new `src/costing/` (pure), `src/research/prices.ts`, `src/research/rates.ts`, `src/research/web/price-page.ts`, `src/commands/parts-cost.ts`. Changed: `src/commands/create.ts`, `src/agent/prompts.ts`, `src/capabilities/handlers.ts`, `src/config.ts`, `src/cli.ts`.
- **Depends on**: nothing for the calculator, the question and the soft-target prompt. The BOM estimate needs the version 2 manifest (#641), and the cost revision needs its part specs and comparator. Web prices need the finder and page checks of #653. Seller APIs need the source modules of add-part-verification (#585), which are not built yet, and can follow later.
- **Unchanged**: `check` and `export` stay offline and ignore cost, and order files are byte-identical. ERC, DRC, drift and verification gates do not read a price. Without a target, the agent's prompts and tool list are byte-identical to today's.
- **New dependencies**: none.
- **Specs**: SPEC.md §2.5, §3 and §5, and new acceptance criteria AC-28.x, updated with each code change. AC-25 is taken by #585, AC-26 by #589 and AC-27 by #661.
- **This PR is planning only.** It changes no code.
