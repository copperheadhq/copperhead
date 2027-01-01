# add-pricing-checker: Design

## Context

`create` runs eight stages. Stage 3, part selection, writes `docs/parts.intent.json` and renders BOM.md from it. Stage 4 draws the schematic. Until stage 4 starts, swapping a part is an edit to one JSON file. After it, a swap can mean a new symbol, new wiring and a new layout. So a budget is useful in two places: before parts are chosen, and right after.

Facts about the code that shape the design:

| Fact | Consequence |
| --- | --- |
| `budgets` keys are printed under "Hard budgets … treat as constraints" (`src/agent/prompts.ts`) | A cost target needs its own key and its own prompt section (D3) |
| Stage 1 is told to record every budget it states with `record_constraint` | A price in the brief would become a hard constraint unless stage 1 is told otherwise (D3) |
| `finish` in stage 3 already checks the stage's contract, and a failed run rolls back to its snapshot (`src/commands/create.ts`) | The cost revision can use the same hook: code decides, and a rejected attempt leaves nothing behind (D7) |
| A rollback runs `git reset --hard` and `git clean -fd`, which can delete a config file not yet committed | The answer is held in memory and written again before each stage (D2) |
| `export bom` drops unverified rows and rows without an MPN before it groups them | An estimate built from the order file would look too cheap, so it reads the manifest (D5) |
| Stage 6 writes the JLCPCB order file | The estimate prices that build by default, not a DigiKey cart (D6) |

Code references are to `main` at `30788db`, and to #641 at `8d1dbbb` for the version 2 manifest.

## Goals / Non-Goals

**Goals:**

- The user is asked once, early, and can skip with one key.
- Part selection aims for the target, and a miss is found while a swap is still cheap.
- Cost never outranks a requirement, a rating, a verified part number or a gate.
- An estimate never looks more complete or more certain than it is.
- The same inputs always give the same estimate.

**Non-goals:** PCB fabrication, assembly, shipping, tax and duty; currency conversion; splitting one order across suppliers; negotiated prices; placing orders; changing parts for cost once a schematic exists; a cost gate in `check` or CI.

## Architecture

```mermaid
flowchart TD
  U[User: question or flags] --> T[Cost target in config]
  T --> P[Soft-target prompt section]
  P --> S3[Stage 3: part selection]
  S3 --> M[parts.intent.json]
  M --> D[Demand adapter]
  SRC[Supplier sources via net.ts] --> O[Offers]
  F[Supplied offers file] --> O
  D --> K[Pure calculator: src/costing]
  O --> K
  T --> K
  K --> V{Result}
  V -->|within, near, unknown| S4[Stage 4: schematic]
  V -->|over| R[One cost revision]
  R -->|accepted by code| S4
  R -->|rejected: keep the original| S4
```

| Module | Does | Must not |
| --- | --- | --- |
| `src/costing/money.ts` | Exact decimal amounts | Use floating point for money |
| `src/costing/estimate.ts` | Order quantity, line cost, totals, coverage | Import `node:fs`, the network, a clock, a provider or KiCad code |
| `src/costing/verdict.ts` | Compares an estimate with the target | Know where a price came from |
| `src/costing/demand.ts` | Manifest to demand lines | Read BOM.md or an order file |
| `src/costing/target.ts` | Reads and validates `costTarget` and the flags | Prompt |
| `src/research/prices.ts` | Turns supplier responses into offers | Be reachable from `check` or `export` |
| `src/commands/parts-cost.ts` | The command and its report | Fetch without `--refresh` |
| `src/commands/create.ts` | Asks, runs the check, runs the revision | Stop a run over cost |

## Decisions

**D1. Ask before anything else, once.** `create` resolves the target before stage 1, in this order; the first that applies wins:

1. `--no-budget`: no target, and the skip is remembered.
2. `--budget <usd>`, with an optional `--boards <n>`.
3. `costTarget` already in the config (a resumed run, or one the user wrote).
4. In a terminal, the question.
5. Otherwise no target, with one line saying how to set one.

```text
Target parts cost per board in USD? Parts only: no PCB, assembly or shipping.
Copperhead aims for this but will not stop over it. [Enter to skip] 12
How many boards will you build? Prices depend on it. [5]
```

- The prompt accepts `12`, `12.50` and `$12.50`. Zero, a negative number, another currency or other text is asked again, and three bad answers count as a skip. A bad flag value exits with an error before any model call.
- The question does not depend on `--interactive`, which controls approval gates. It needs a terminal on both stdin and stdout, the rule the turn-budget prompt already uses. The MCP server, CI and pipes never see it.
- If the brief contains a dollar amount ("under $15"), the prompt quotes it as a suggestion. It is never adopted without an answer, because "$15" may be a retail price. With no terminal, the same text is printed with the flag to use.
- The default of 5 boards is a typical minimum PCB order. It is shown, so the user can change it.

**D2. Where the target lives.** In `.copperhead/config.json`:

```json
"costTarget": { "perBoard": "12.00", "currency": "USD", "boards": 5, "basis": "jlcpcb", "tolerancePct": 10 }
```

- `perBoard` is a decimal string, so no float is ever involved. `currency` must be `USD`.
- `basis` is the supplier the build is priced at: `jlcpcb` (default), `digikey`, or `file` for supplied offers.
- A skip is stored as `"costTarget": { "skipped": true }`, so a resume does not ask again.
- A malformed value is reported and treated as no target. It does not fail a run.
- The resolved target is held in memory for the whole run and written again if a rollback removed it. The first stage that commits also commits it.
- A flag on a resumed run replaces the stored target, and the change is logged.
- The config is committed, so anyone who can read the repository can read the target. The documentation says so.

**D3. Soft by construction, not by wording alone.** Four separate things keep the target from acting as a hard limit:

1. *Separate storage.* It is never copied into `budgets` or `.copperhead/constraints.json`, so nothing that enforces those can see it.
2. *A separate prompt section*, present only when a target is set, in `create` stages 1 to 3 and in `do`:

   > **Cost target (soft):** about $12.00 of parts per board, for 5 boards. Aim for it. Priorities, highest first: safety and electrical ratings; the requirements in SPEC.md and the constraint registry; parts that are installed here, real and verifiable; then cost. Between parts that satisfy everything above, take the cheaper one. Never lower a rating, drop a function or guess a part number to save money. Never refuse or stop because of cost: finish the work and say what drives the cost.

3. *Stage 1 is told* to write a price from the brief in SPEC.md as a target and not to call `record_constraint` for it. During `create`, `record_constraint` also refuses a key with a `cost` or `price` segment and points to `costTarget`.
4. *No gate reads it.* No finish check, ERC, DRC, drift, `check` or export path imports `src/costing/`. An import test holds this. `finish` also rejects a refusal whose only blockers are about cost and tells the agent to complete the work. Without that, a refusal citing an unregistered key goes to the retry path (AC-18.8), and repeated refusals could still end the run.

A user who really wants a hard limit can still put a key in `budgets`, which behaves as it does today.

**D4. The calculator (from #696).** Its inputs are demand lines, offers, the target and an evaluation time. An offer is one supplier's one SKU in one packaging: identity, currency, price tiers, minimum, multiple, cap, fixed fee, stock, source URL and the time it was read.

- For each price tier, take the smallest quantity that covers the demand, the minimum and the multiple, and that falls inside the tier. Compare the tiers by total cost; on a tie, the smaller quantity wins. This finds "buy 250 for less than 200".
- Money is held as integer millionths of a dollar. Each line is rounded once to cents, half up, and the total is the sum of the rounded lines. The per-board figure divides the total and is for display only; the verdict compares whole-build amounts.
- Lines that buy the same SKU are merged before tiers, minimums and stock apply, so stock is never counted twice.
- Two costs are computed: the lowest, and the lowest that reported stock covers. Unknown stock is not zero stock, and it is reported as unknown.
- Graduated prices (a different rate for each slice of one order) and conditional fees ("free above 100") are refused, because the tier search is only correct for one rate per order and a fixed fee.
- A missing order rule is never guessed. If the multiple or the fee is not known, the price is shown as a reference and the line stays unpriced.
- An offer older than 24 hours at the evaluation time, dated in the future, in another currency, or for another MPN or packaging is not used, and the reason is listed.

**D5. Demand comes from the manifest, before any order filter.**

| Entry | Demand |
| --- | --- |
| Fitted part with an MPN or LCSC number | Priced |
| Off-board part that is bought (a battery, a cable) | Priced |
| Required part with no part number | Unpriced: `no-part-number` |
| Part with an unresolved CONFLICT or web mismatch (add-part-verification) | Unpriced: `identity-conflict` |
| Part not yet verified | Priced, and counted in an "unverified" total |
| `dnp` or `noPart` | No demand |

Pricing unverified parts differs from #696. At stage 3 almost every part is unverified, so leaving them out would make the first estimate empty. The exact MPN or supplier number must still match the offer, and the report states how many priced lines are unverified.

For a distributor the quantity is `orderQuantity`, the rule `export bom` uses, with the same spares. For JLCPCB it is count per board × boards, because JLCPCB sets the quantity from the board count and adds its own attrition, which the report says is not included.

**D6. Price the build the pipeline makes.** `create` ends in a JLCPCB order file, so the default basis is JLCPCB's parts catalog, matched by LCSC number. Two suppliers are never mixed in one total: a total made from the cheapest line at each is an order nobody can place.

When offers from several suppliers are available, `parts cost --compare` prices the whole BOM at each one separately (#696's baskets). It shows the lowest and highest total among the suppliers that cover every line, and lists the others with what they lack. It is an observed range, not a forecast, and there is no averaging. The result against the target always comes from the chosen basis, so adding a supplier cannot change it.

JLCPCB also charges a setup fee per distinct extended part. That is an assembly charge, so it is outside the total, but it can exceed the price of the part on a small build. The report therefore gives the number of extended parts, and the soft-target prompt prefers a basic part where one fits.

**D7. Result, and what each one does.**

| Result | When | `create` does |
| --- | --- | --- |
| `no-target` | No target is set | Prints the estimate if offers exist; otherwise nothing |
| `within` | Every line is priced and covered by stock, and the total is at or below the target | Continues |
| `near` | Same, and the total is above the target by no more than `tolerancePct` | Continues, and says by how much |
| `over` | The priced lines alone exceed the target plus tolerance, even if others are missing | One cost revision, then continues |
| `unknown` | Anything else | Continues, and lists what is missing |

An incomplete estimate can prove `over`, because a missing line only adds cost. It can never prove `within`. The tolerance is there because prices move daily, and reworking a design over 2% is not worth it.

*The cost revision.* It runs at most once per run (`costTarget.maxRevisions`, default 1, 0 to turn it off), after stage 3 has been committed and before the schematic is scaffolded:

With `--interactive`, which turns the human gates back on, the user sees each proposed swap and its saving and approves or declines the set before it is committed. This is #696's engineer review. Without the flag, the rules below decide alone.

1. The pipeline keeps the committed manifest as the baseline and starts one agent run. Its prompt holds the gap, the lines that cost the most and the rules below.
2. The agent edits `parts.intent.json`, calls `draft_bom`, and calls `finish`.
3. `finish` runs the acceptance check in code. Every rule must hold:
   - the manifest validates, and BOM.md is its render (the stage 3 contract);
   - the same refs are fitted, with the same values and categories, and `requirements` is unchanged;
   - each replaced part is no worse than the original in any spec the original states, by the registry comparator of add-structured-part-specs; a field the comparator cannot judge counts as worse;
   - an IC, a module or a transistor is replaced only by an alternate the baseline manifest already lists for it;
   - no part gains a verification conflict, and every replaced part has an exact offer;
   - both manifests, estimated with the same offers and time, show a lower total.
4. If a rule fails, the agent is told which one and may try again within the run's turn limit. If the run ends without passing, the normal rollback restores the baseline.
5. The pipeline goes on to stage 4 in every case.

Ideas the rules do not allow, such as a different MCU or dropping a feature, are design decisions. The agent lists them in its reply and the report shows them as suggestions.

In a terminal, a run that is still `over` asks once: continue (the default), or stop to edit. With no terminal it continues. This is the only place a cost can pause a run, and it pauses only for the user's own choice.

*Resume.* The result is cached under `.copperhead/cache/` by manifest hash and target, so a resumed run does not repeat a revision. On a fresh clone the cache is empty and at most one more revision can run. Once a schematic has symbols, only the estimate is printed.

**D8. Price sources, and who may see a price.** `src/research/prices.ts` maps the product responses of add-part-verification's sources into offers. It adds no host, credential or quota. Lookups happen in two places only: `parts cost --refresh`, and the cost check of a `create` run that has both a target and a configured source. Each component is looked up at most once per run, and a response less than 24 hours old is reused.

Every source declares two permissions:

| Source | Stored | Committed | Shown to the model |
| --- | --- | --- | --- |
| `jlcpcb`, `lcsc` | Local evidence store | Result and total | Yes, as in add-part-research-tools D3 |
| `digikey` | Local evidence store | Nothing | No |
| Supplied offers file | The user's file | Nothing | Only if the file says `"shareWithModel": true` |

DigiKey's agreement forbids disclosing its data to third parties, and a hosted model is one. So with a DigiKey basis the estimate is printed in the terminal only. The cost revision does not run, because its prompt would carry prices or facts derived from them. Transcripts follow the same rule, since a tool result goes to both. Task 4.1 confirms the terms of each source before its code is written.

Without credentials there are no live prices. The run still asks for a target and still steers by it, the result is `unknown`, and the report says which variables to set or how to supply a file. Prices read from web pages (#653) are left out: a page price has no order rules, and that check proves identity, not an order.

**D9. The agent can ask for the estimate during stage 3.** A read-only tool, `estimate_cost`, prices the manifest as it stands with the offers already fetched, so the agent does not have to wait for the check to learn that it is over. It is present only when a target is set and the basis may be shown to the model. It changes nothing, so like `check_drift` it needs no unlock. It never fetches and never returns a price it cannot cite.

**D10. The report.** `create` prints it after stage 3, `parts cost` prints it on demand, and `--json` gives the same fields.

```text
Parts cost, 50 boards, JLCPCB catalog prices read 2027-01-01 09:12 UTC
  U1   STM32G031K8T6     50 pcs   $2.60   $130.00
  J1   USB4105-GF-A     100 pcs   $1.35   $135.00
  U2   TLV75533PDBVR     50 pcs   $0.60    $30.00
  3 of 3 lines priced and in stock (3 unverified), 2 extended parts
  Total $295.00, $5.90 per board. Target $5.00: over by 18%.
Not included: PCB, assembly and setup fees, attrition, shipping, tax.
```

The prices above are made up. The full report goes in the run directory, which is gitignored. When the basis may be committed, the pipeline also appends one entry to `docs/DECISIONS.md` with the target, the result, the total, the time and any swap made for cost. Otherwise the entry says only that a target was set and the estimate is local. Prices never enter the manifest, BOM.md, `constraints.json` or the verification record.

**D11. `copperhead parts cost`.** `parts cost [--boards N] [--budget USD] [--basis S] [--compare] [--offers file] [--demand file] [--refresh] [--as-of T] [--json]`.

- It is offline unless `--refresh` is given, and never calls a model.
- `--demand` with `--offers` works in an empty directory, with no project and no KiCad. This is #696's standalone checker.
- `--budget` and `--boards` apply to that one report and do not change the config.
- It exits 0 whenever it produced a report, `over` included, and 2 on bad input. A soft target has no failing exit code, so nobody can turn it into a CI gate by accident.

**D12. Data contract (from #696).** The calculator reads two versioned documents. The manifest adapter and the supplier sources build the same objects in memory, so a project and a pair of files give the same answer.

```json
{
  "schemaVersion": 1,
  "boards": 100,
  "lines": [
    { "id": "controller", "refs": ["U1", "U2"], "manufacturer": "Example Devices", "mpn": "EX100", "quantity": 200 }
  ]
}
```

```json
{
  "schemaVersion": 1,
  "shareWithModel": false,
  "offers": [
    {
      "supplier": "Example Parts A", "currency": "USD",
      "manufacturer": "Example Devices", "mpn": "EX100", "sku": "EX100-CT", "packaging": "cut_tape",
      "sourceUrl": "https://supplier-a.example/parts/EX100-CT", "observedAt": "2026-12-24T05:00:00Z",
      "order": { "minimum": 1, "multiple": 1, "cap": null },
      "tiers": [{ "from": 1, "unitPrice": "0.20" }, { "from": 250, "unitPrice": "0.15" }],
      "fixedFee": "0.00", "stock": 220
    }
  ]
}
```

| Field | Rule |
| --- | --- |
| `id` | Unique. A duplicate is an input error |
| `quantity` | Final demand, spares included. Omitted when unknown, which leaves the line unpriced |
| `sku`, `packaging` on a line | Optional pins. A pinned line matches only that offer |
| Several offers still match an unpinned line at one supplier | Cut tape is used if exactly one offer has it; otherwise the line is unpriced: `ambiguous` |
| `cap` | `null` means the supplier states no cap. A missing key means unknown, and the line is unpriced |
| `multiple` | Counted from zero. #696 also allows an origin; no source here needs one |
| `fixedFee`, `stock` | `"0.00"` and `0` are values. A missing key means unknown |
| Money | Decimal strings with at most six decimal places |

A malformed document is an input error (exit 2). One unusable offer is listed with its reason, and the other lines are still priced.

**D13. Compare with the cart, and change nothing.** The DigiKey and Mouser carts name parts by MPN and leave out some rows, so the cart can buy something other than what was priced. For those bases the report lists the parts the cart omits, each quantity that differs (buying 250 when the cart says 200), and that the cart does not fix the packaging. The cart files stay byte-identical.

## Worked example

Target $5.00 per board for 50 boards, so $250.00 for the build. All prices are made up.

| Line | Needed | Tiers | Cheapest order |
| --- | ---: | --- | ---: |
| U1, one per board | 50 | $2.90 from 1, $2.60 from 50 | 50 × $2.60 = $130.00 |
| J1, two per board | 100 | $1.50 from 1, $1.35 from 100 | 100 × $1.35 = $135.00 |
| U2, one per board | 50 | $0.60 from 1, $0.42 from 100 | 50 × $0.60 = $30.00 (100 would cost $42.00) |

The total is $295.00, or $5.90 per board. With 10% tolerance the limit is $275.00, so the result is `over` and the revision runs. J1 costs the most.

- **Accepted:** the agent finds a connector with the same pin count, pitch, orientation and current rating at $0.80 from 100. J1 becomes $80.00 and the total $240.00, or $4.80 per board: `within`.
- **Rejected:** the cheaper connector is rated 3 A and the original 5 A. The comparator finds the current rating worse, `finish` names it, and the original stays. The run continues at $5.90 per board and the report says so.
- **Incomplete:** J1 has no offer. The priced lines come to $160.00, which proves nothing, so the result is `unknown` and J1 is named.

## Relation to #696

| Topic | #696 | This change |
| --- | --- | --- |
| Calculator, tier search, exact money, stock-covered cost | Defined there | Kept (D4) |
| Standalone use on supplied files | `price estimate` | Kept, as `parts cost --demand --offers` |
| Early optional budget, per board, kept apart from `budgets` | Proposed | Kept, with flags, storage and rollback behavior defined (D1 to D3) |
| First supplier | DigiKey cut tape | JLCPCB, the build `create` makes (D6) |
| Several suppliers | A range across complete baskets | Kept as `--compare`; one chosen basis decides the result (D6) |
| Input and output documents | Versioned demand and offers | Kept, with the order origin left out (D12) |
| Cart differences | Shown, cart unchanged | Kept (D13) |
| Unverified parts | Unpriced | Priced and counted (D5) |
| Over budget with lines missing | Indeterminate | `over`, when the priced lines alone exceed the target (D7) |
| When over | Options for the engineer to choose from | One revision under fixed rules; the engineer approves it with `--interactive` (D7) |
| Conflicting budget inputs | Rejected | A flag replaces the stored target, and the change is logged (D1, D2) |
| Restricted prices and the model | Kept out of prompts | Same, enforced per source (D8) |

This change takes in #696's architecture and is proposed as the one plan for the feature, so that only one is implemented. #696's calculator slice is task group 1 and can start right away.

## Verification

| Area | Cases | Must hold |
| --- | --- | --- |
| Arithmetic | Buying up wins and loses, ties, zero price, fixed fee, fractions of a cent | Matches a brute-force search over bounded random offers |
| Order rules | Minimum, a multiple that skips a tier, cap below the need, unknown rule | Only legal quantities; unknown is never treated as free |
| Stock | 220 in stock for 200 needed with a break at 250; zero; unknown; two lines on one SKU | Stock is counted once; unknown is not zero |
| Offers | Wrong MPN, packaging or currency; stale; dated in the future; ambiguous | Not used, and the reason is shown |
| Coverage | Missing connector, `dnp`, `noPart`, off-board, conflict, empty BOM | No required part disappears |
| Target | Skip, flag, resume, rollback, no terminal, exactly on the target, within tolerance, incomplete | No hang, no second question, no false `within` |
| Revision | Better, worse, unlisted IC, changed refs, out of turns, declined by the user | The baseline survives every rejection |
| Boundaries | `check`, `export`, no credentials, restricted source, error paths | No new network call, no disclosed price, identical order files |

## Risks / Trade-offs

- **The model treats the target as a hard limit anyway**, and picks a weaker part. Ratings, requirements and verification are checked by the same code as today, and the live evaluation (task 6.3) compares runs with and without a target.
- **A cheaper part is worse in a way no spec states**, such as quality or lifetime. Every swap is listed in the report and in DECISIONS.md, new parts stay marked UNVERIFIED, and ICs, modules and transistors change only to a listed alternate.
- **Most users have no supplier credentials**, so their result is `unknown`. Steering still works, and the report says what to set. Task 4.2 measures how many lines of a real BOM can be priced before this ships.
- **Prices move.** Every report carries its time, offers expire after 24 hours, and the tolerance absorbs small changes.
- **An extra agent run costs turns.** It happens only on `over`, once, and shows as its own row in the cost table.
- **Two open plans for one feature.** #696 is still open. The table above maps it onto this change, so nothing in it is lost if this one goes forward.

## Migration

None. An existing project has no `costTarget` and behaves as before, except that an attended `create` asks its question once. Scripts that drive `create` through a real terminal can pass `--no-budget`.

## Open questions

1. Do reviewers, including #696's author, agree that this change replaces #696 as the plan?
2. Is JLCPCB the right default basis, or should the prompt also ask how the boards will be assembled?
3. Are 10% tolerance and one revision the right defaults?
4. Is USD enough for a first version? Other currencies need an exchange rate with its own source and date.
5. Should the default build be 5 boards, or 1 to match `export bom`?
