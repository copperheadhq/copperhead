# add-pricing-checker: Proposal

## Why

`copperhead create` picks every part of a board without knowing what the user wants to spend. The user learns the parts cost after the schematic and layout exist, when changing a part means redoing both. Nothing asks for a budget, nothing estimates the BOM, and the one place a budget can be written today (`budgets` in `.copperhead/config.json`) is the wrong one: those keys reach the agent as hard constraints, so a price would make it refuse a design instead of looking for a cheaper part.

This change asks for a parts budget at the start, steers part selection toward it, and estimates the finished BOM while parts can still be swapped cheaply. The budget is a target. Copperhead tries to meet it and says plainly when it did not, but it never stops a run over cost and never gives up a rating, a requirement or a verified part number to save money.

It builds on the costing plan in [#696](https://github.com/copperheadhq/copperhead/pull/696) and the discussion on [#585](https://github.com/copperheadhq/copperhead/pull/585#issuecomment-7797932344). The calculator, the worked examples and the standalone use are that plan's. This change takes them in and adds the architecture around them: the question, the soft-target rules, the cost revision, the price sources and the order to build it in. It is proposed as the one plan for the feature. [design.md](design.md#relation-to-696) lists what is kept and what differs.

## What Changes

- **`create` asks for a budget first.** In a terminal it asks for a target parts cost per board in USD, and for the number of boards, before stage 1. Enter skips it. `--budget`, `--boards` and `--no-budget` answer without a prompt, and a run with no terminal never waits for one. A resumed run does not ask again.
- **The target is soft, by construction.** It is stored as `costTarget` in the config, never in `budgets` and never in the constraint registry. The agent sees it in its own prompt section with a fixed order of priorities, in which cost comes last.
- **A pure price calculator** (`src/costing/`): demand and offers in, an estimate out. Exact money, price breaks, minimums, order multiples and stock. No files, network, clock or model.
- **A cost check after part selection**, before any schematic exists. The result is `within`, `near`, `over` or `unknown`, with every unpriced line named.
- **One bounded cost revision when the estimate is over.** The agent gets the lines that cost the most and one attempt to lower them. Code accepts the result only if every requirement still holds and the estimate went down. Otherwise the original selection stays. Either way the run continues.
- **`copperhead parts cost`**: the same estimate on demand. Offline by default; `--refresh` fetches prices. It also works outside a project, on supplied demand and offer files, and `--compare` shows the range across suppliers.
- **Price sources** reuse the supplier modules of add-part-verification, with its credentials, quotas and network boundary. Each source declares whether its prices may be committed and whether they may be shown to the model.

## Capabilities

### New Capabilities

- `parts-pricing`: offers, order quantities, estimates, coverage and price sources.
- `cost-target`: asking for the budget, storing it, steering by it, the cost check and the cost revision.

### Modified Capabilities

- `cli-surface`: `create --budget`, `--boards` and `--no-budget`; `parts cost`.
- `safety-rails`: the network boundary admits `parts cost --refresh` and the cost check of `create`; where restricted prices may appear.

## Impact

- **Code**: new `src/costing/` (pure), `src/research/prices.ts` (the only networked part), `src/commands/parts-cost.ts`. Changed: `src/commands/create.ts`, `src/agent/prompts.ts`, `src/capabilities/handlers.ts`, `src/config.ts`, `src/cli.ts`.
- **Depends on**: nothing for the calculator, the question and the soft-target prompt. The BOM estimate needs the version 2 manifest (#641). Live prices need the supplier sources of add-part-verification (#585), which are not built yet.
- **Unchanged**: `check` and `export` stay offline and ignore cost, and order files are byte-identical. ERC, DRC, drift and verification gates do not read a price. Without a target, the agent's prompts and tool list are byte-identical to today's.
- **New dependencies**: none.
- **Specs**: SPEC.md §2.5, §3 and §5, and new acceptance criteria AC-28.x, updated with each code change. AC-25 is taken by #585, AC-26 by #589 and AC-27 by #661.
- **This PR is planning only.** It changes no code.
