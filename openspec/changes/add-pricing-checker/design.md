# add-pricing-checker: Design

## Context

`create` runs eight stages. Stage 3, part selection, writes `docs/parts.intent.json` and renders BOM.md from it. Stage 4 draws the schematic. Until stage 4 starts, swapping a part is an edit to one JSON file. After it, a swap can mean a new symbol, new wiring and a new layout. So a budget is useful in two places: before parts are chosen, and right after.

Facts about the code that shape the design:

| Fact | Consequence |
| --- | --- |
| `budgets` keys are printed under "Hard budgets … treat as constraints" (`src/agent/prompts.ts`) | A cost target needs its own key and its own prompt section (D3) |
| Stage 1 is told to record every budget it states with `record_constraint` | A price in the brief would become a hard constraint unless stage 1 is told otherwise (D3) |
| `finish` in stage 3 already checks the stage's contract, and a failed run rolls back to its snapshot (`src/commands/create.ts`) | The cost revision can use the same hook: code decides, and a rejected attempt leaves nothing behind (D10) |
| A rollback runs `git reset --hard` and `git clean -fd`, which can delete a config file not yet committed | The answer is held in memory and written again before each stage (D2) |
| `export bom` drops unverified rows and rows without an MPN before it groups them | An estimate built from the order file would look too cheap, so it reads the manifest (D5) |
| `parts verify --web` (#653) already finds product pages with the configured model's web search, downloads them under `robots.txt`, and proves which part they are about | Price pages are found and proven the same way, with no supplier key (D6, D7) |

Code references are to `main` at `30788db`, to #641 at `8d1dbbb` for the version 2 manifest, and to #653 at `91ca1bb` for the web check.

### What the web gives today

Measured on 2027-01-01: one plain request per page, `robots.txt` obeyed, 17 product pages on 16 sites, for three common parts (`ATMEGA328P-AU`, `USB4105-GF-A`, `CL21A106KAYNNNE`).

| Result | Sites |
| --- | --- |
| Price breaks a program can read | LCSC, Findchips, The Parts Direct |
| One price, with no quantity | Octopart, Lion Circuits |
| Page opens, no usable price in it | Avnet, Microchip, Electronics Datasheets |
| Bot wall, 403 or 404 | DigiKey, Mouser, Arrow, Newark, TME, Farnell, OEMsecrets, Future |

What follows from it:

1. **Reading shop pages alone rarely gives a range.** Of the large distributors only LCSC could be read. #653 found the same for specs.
2. **Aggregators have the range, and limit who may take it.** One Findchips page listed the exact connector at six sellers with price breaks. But the terms of Supplyframe, which runs it, bar scripts that run automated searches or mine data, and Octopart's terms restrict automated access. Their data has to come through an API (D6).
3. **A bare price misleads.** LCSC's structured data gave $1.40 for a part whose own price list starts at $2.19 for one piece, and a question-and-answer block on the same page said $2.35. Only a price tied to a quantity can be used (D7).
4. **Prices come in local currency.** Findchips, Octopart and Lion Circuits answered in the visitor's currency, not USD. Refusing other currencies would throw away most web prices (D8).
5. **Neighbouring parts are everywhere.** Searches for one part returned pages for `ATMEGA328PB-AU`, `USB4105-GF-A-060` and `-120`. The part number must match exactly.

### Field trial on 20 parts

Run on 2027-01-01 for task 0.3: 6 ICs and modules, 4 connectors, 5 passives and 5 discretes, with the real finder and page download of #653 at `91ca1bb`, the price instructions of D6, and a throwaway price reader. Every part was searched twice. Run A used the instructions as first drafted. Run B also named 12 distributors that were expected to refuse, and told the finder to look elsewhere.

| Measure | Run A | Run B |
| --- | ---: | ---: |
| Parts with two or more sellers, as the throwaway reader read them | 4 | 8 |
| The same, with the pages read by hand (the best a reader could do) | 5 | 12 |
| The same, by hand, without copies of another seller and sellers whose smallest order is over 100 pieces | 5 | 9 |
| Pages proposed | 136 | 95 |
| Pages refused with 403 | 97 | 39 |
| Searches, all parts | 64 | 91 |
| Pages opened by the finder, all parts | 6 | 98 |
| Time to find pages for one part, median and longest | 16 s, 115 s | 44 s, 110 s |

**Fewer than half of the parts got two or more usable sellers, so the aggregator API (task group 4) is built before prices from websites (group 5).** Run B passes the mark of 10 only if copies and large minimum orders are counted.

- **LCSC was read for 18 of 20 parts**, and was the only usable seller for 7. PCBX gave prices for 4 parts, and every other site for one or two.
- **DigiKey, Mouser, Arrow, Newark, Farnell, TME, RS and Future refused every page.** Most smaller shops did too. Other pages opened as a bot check or as an empty shell. No page was refused by `robots.txt`.
- **One part had no usable seller**: the terminal block `1935161`.
- **Two sellers do not make a useful range.** Over both runs, 11 parts had two or more independent sellers. After the rules of D9, the highest cost was within three times the lowest for 5 of them at 10 pieces, and for 7 at 100. The widest was a 4.7 kΩ resistor: $0.36 at one seller and $16.00 at the other, each for an order of 100 pieces.

The pages also held traps that the rules now cover:

| Seen | Rule |
| --- | --- |
| The finder left LCSC out for two parts that LCSC sells | LCSC is always asked for (D6) |
| Most of run A went to sites that refuse | Sites known to refuse are not proposed (D6) |
| LCSC's `AO3400A` page also lists another product code with the same part number, at less than half the price | Only the list under the page's own product code is read (D7) |
| Hotenda shows $0.24 for 1 and $0.00 for 25, marked "for reference only". The throwaway reader accepted part of it | The whole table is refused (D7) |
| OMO Electronic shows its own prices, and below them a "market price" list with DigiKey's stock numbers | A list that belongs to another seller is not an offer (D7) |
| Concentric Silicon lists a price from 1, with a minimum and steps of 100 | The stated minimum wins over the table (D7) |
| HS Electronik lists `MMBT3904LT1G` at LCSC's exact six quantity steps, each about 13% lower | A copied price list does not add a seller (D9) |

Limits of the trial: one day, one location, one model (the login's default, Claude Sonnet 5). Pages were downloaded under a generic user agent, not copperhead's own, so some sites may answer copperhead differently. Findchips and Octopart were left out because of their terms. Task 8.3 repeats it with the finished code.

## Goals / Non-Goals

**Goals:**

- The user is asked once, early, and can skip with one key.
- Part selection aims for the target, and a miss is found while a swap is still cheap.
- Cost never outranks a requirement, a rating, a verified part number or a gate.
- The answer is a range across several sellers, not one price, and it says how many sellers it rests on.
- An estimate never looks more complete or more certain than it is.
- The same pages and API responses always give the same estimate.
- It works without a supplier key, as far as the web allows.

**Non-goals:** PCB fabrication, assembly, shipping, tax and duty; finding the best way to split an order; negotiated prices; getting past a site's bot protection; placing orders; changing parts for cost once a schematic exists; a cost gate in `check` or CI.

## Architecture

```mermaid
flowchart TD
  U[User: question or flags] --> T[Cost target in config]
  T --> S3[Stage 3: part selection aims for it]
  S3 --> M[parts.intent.json]
  M --> D[Demand: part and quantity]

  D -->|part number and maker only| F[FINDER: model with web search]
  F -->|page URLs only| N[net.ts: URL rules, robots.txt, download]
  N --> E[(Local evidence store: exact bytes)]
  E --> P[Price reader: right part, quantity, price, currency]
  A[Seller and aggregator APIs, if keys are set] --> O[Offers]
  X[Supplied offers file] --> O
  P --> O
  FX[Daily exchange rates] --> K

  D --> K[Pure calculator: cost at each seller]
  O --> K
  K --> R[Range: low, typical, high]
  R --> V{Against the target}
  V -->|within, likely, near, unknown| S4[Stage 4: schematic]
  V -->|over| C[One cost revision, checked by code]
  C --> S4

  classDef ai fill:#f2b57e,stroke:#b87333,color:#15181c
  class F ai
```

The orange box is the only model in the price path, and it returns URLs only. Code reads every price from bytes it downloaded itself.

| Module | Does | Must not |
| --- | --- | --- |
| `src/costing/money.ts` | Exact decimal amounts and conversion at a given rate | Use floating point for money |
| `src/costing/order.ts` | Cheapest legal order at one seller (D4) | Import `node:fs`, the network, a clock, a provider or KiCad code |
| `src/costing/range.ts` | Merges sellers, drops outliers, gives low, typical and high (D9) | The same |
| `src/costing/verdict.ts` | Compares a range with the target (D10) | Know where a price came from |
| `src/costing/sellers.ts` | Versioned table: seller names, hosts, aliases, kind | Guess a seller's kind |
| `src/costing/demand.ts` | Manifest to demand lines | Read BOM.md or an order file |
| `src/costing/target.ts` | Reads and validates `costTarget` and the flags | Prompt |
| `src/research/web/price-page.ts` | Reads offers from one stored page (D7) | Fetch, or trust anything the model wrote |
| `src/research/prices.ts` | Runs the sources and returns offers | Be reachable from `check` or `export` |
| `src/research/rates.ts` | Daily exchange rates through `net.ts` | Invent a missing rate |
| `src/commands/parts-cost.ts` | The command and its report | Fetch unless asked |
| `src/commands/create.ts` | Asks, runs the check, runs the revision | Stop a run over cost |

Reused from #653 without change: the finder's isolated session and correction turn, the `web-evidence` network profile, the evidence store, the text extractor and the exact part-number proof.

## Decisions

**D1. Ask before anything else, once.** `create` resolves the target before stage 1, in this order; the first that applies wins:

1. `--no-budget`: no target, and the skip is remembered.
2. `--budget <usd>`, with an optional `--boards <n>`.
3. `costTarget` already in the config (a resumed run, or one the user wrote).
4. In a terminal, the question.
5. Otherwise no target, with one line saying how to set one.

```text
Target parts cost per board? Parts only: no PCB, assembly or shipping.
Copperhead aims for this but will not stop over it. [Enter to skip] 12
How many boards will you build? Prices depend on it. [5]
Look up prices on the web? Part numbers are sent to Claude Code's web search. [Y/n]
```

- The prompt accepts `12`, `$12.50` and `12 EUR`. USD is the default, and any currency in the daily rate list works (D8). Zero, a negative number or other text is asked again, and three bad answers count as a skip. A bad flag value exits with an error before any model call.
- The question does not depend on `--interactive`, which controls approval gates. It needs a terminal on both stdin and stdout, the rule the turn-budget prompt already uses. The MCP server, CI and pipes never see it.
- If the brief contains a dollar amount ("under $15"), the prompt quotes it as a suggestion. It is never adopted without an answer, because "$15" may be a retail price. With no terminal, the same text is printed with the flag to use.
- The web question names the provider that would search, and is asked only when that provider can. A run with no terminal uses the web only if `--web-prices` or the config says so.
- The default of 5 boards is a typical minimum PCB order. It is shown, so the user can change it.

**D2. Where the target lives.** In `.copperhead/config.json`:

```json
"costTarget": { "perBoard": "12.00", "currency": "USD", "boards": 5, "web": true, "tolerancePct": 10 }
```

- `perBoard` is a decimal string, so no float is ever involved. `currency` is a code from the daily rate list.
- `web` allows price lookups on the web. It is off unless the user turned it on, like `verify.web` in add-part-verification.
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

**D4. The cost at one seller (from #696).** The inputs are a demand line, one seller's offers, exchange rates and an evaluation time. An offer is one seller's one SKU in one packaging: identity, currency, price tiers, minimum, multiple, cap, fixed fee, stock, source and the time it was read.

- For each price tier, take the smallest quantity that covers the demand, the minimum and the multiple, and that falls inside the tier. Compare the tiers by total cost; on a tie, the smaller quantity wins. This finds "buy 250 for less than 200".
- Money is held as integer millionths. Each amount is rounded once to cents, half up, and totals add the rounded amounts. The per-board figure divides the total and is for display only; the verdict compares whole-build amounts.
- Lines that buy the same SKU are merged before tiers, minimums and stock apply, so stock is never counted twice.
- Two costs are computed: the lowest, and the lowest that reported stock covers. The range uses the second. Unknown stock is not zero stock: the offer counts and is marked.
- Graduated prices (a different rate for each slice of one order) and conditional fees ("free above 100") are refused, because the tier search is only correct for one rate per order and a fixed fee.
- Shop pages often leave out the order multiple, the packaging or a fee. #696 refuses such an offer. Here it is used with a multiple of 1 and no fee, and marked `rules-assumed`, because a range for planning can carry that uncertainty and an order cannot. A minimum or multiple the page does state is always applied. An offer with no quantity for its price is never used.
- An offer older than 24 hours at the evaluation time, dated in the future, for another part number, or in a currency with no rate is not used, and the reason is listed.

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

The quantity is `orderQuantity`, the rule `export bom` uses for distributors, with its default spares. The report states the spares, and `--spares` changes them.

`create` writes a JLCPCB order file, and JLCPCB takes parts from the LCSC catalog. So when LCSC covers the whole BOM, its single-order total is the closest one to that build, and the report marks it. JLCPCB's own attrition and its setup fee per extended part are not included; the report gives the number of extended parts when it is known.

**D6. Ask many sellers.** `src/research/prices.ts` asks every source that is available and merges what comes back.

| Source | Key needed | Gives | State |
| --- | --- | --- | --- |
| Aggregator API (Nexar, which carries Octopart data) | Yes: the free plan covers 100 matched parts | Many sellers in one call | New adapter, built first; terms checked before that (task 0.2) |
| Shop product pages, found by web search | No: uses the configured model provider | The sellers whose pages can be read: often only LCSC | Built on #653, with the price reader of D7 |
| Seller APIs (DigiKey, LCSC, JLCPCB) | Yes | One seller each | Shares the source modules of add-part-verification |
| Other seller APIs (TME, Farnell) | Yes | One seller each | Candidates: their terms have not been read |
| Supplied offers file | No | Whatever the user has | D15 |

*Finding pages.* For each distinct part, a price finder runs in the same isolated session as #653's finder, and returns only `{"pages": [...]}`. Its instructions differ: product pages for exactly this part number, each at a **different seller**, where a price is shown, five to eight of them. It is told the part number, the maker and known supplier numbers. It is never told the quantity, the budget or any price seen so far, so it has nothing to steer toward. Product pages already in the verification record are downloaded first, and the finder runs only if fewer than three sellers came from them.

*LCSC is always asked for.* It is the one large distributor that can be read, and the finder still left it out for two parts of the trial. When the manifest has the part's LCSC number, its page is downloaded directly, with no search. Otherwise the finder's instructions ask for the LCSC page by name, and if none comes back the line says `lcsc-not-found`.

*Sites not worth asking.* The finder's instructions name the sites that cannot give a price, so it does not spend its eight pages on them: the distributors that refused every page in the trial, and the marketplaces Amazon, eBay and Walmart, where a listing is a pack from an unknown seller. The list is in `sellers.ts`, and a proposed page on it is not downloaded (`known-to-refuse` or `marketplace`). It saves requests and is not a verdict on terms, so it is kept apart from the denylist. An entry for a refusal comes off when a check with copperhead's own user agent shows that the site can be read.

*Which sites.* `net.ts` decides, as for the web check: HTTPS, public addresses, `robots.txt`, the built-in and configured denylists, one request a second per host, an honest user agent, no second try after a 403. Findchips and Octopart pages join the denylist because of their terms. They come off only with written permission.

*Cost of looking.* One search session per distinct part is the expensive step. Parts are looked up in order of likely cost: ICs and modules, then connectors and electromechanical parts, then the rest, with larger quantities first. `--price-limit` caps the sessions in one run (default 25, as `--web-limit`). Up to three run at once. What a run does not reach is listed as `not-looked-up`, and the next run continues from there. Pages and responses under 24 hours old are reused.

*What to expect.* With no key, more than half of the lines will have one seller or none, as the field trial showed. So without an aggregator key the report calls itself a single-seller estimate wherever that is what it is, says so on each line, and names the keys that would add sellers.

**D7. Reading a price from a page.** The page must first pass #653's identity proof: it names this exact part number under the MPN key. Then the price reader looks for offers, in this order, and the first kind that gives one is used:

1. *Structured data with quantities.* JSON-LD `Offer` entries whose price states the quantity it starts at (`eligibleQuantity`), on a `Product` whose `mpn` or `sku` is this part.
2. *A price table.* Rows pairing a quantity with a unit price, inside the part of the page that #653's row rules assign to this part.
3. *A site reader.* A small, versioned reader for one site whose prices sit in page data. LCSC is the only one at first, because it is the one large distributor that could be read. Add-part-verification rejects scrapers for many sites as fragile, and that still holds: a site reader is added only where a measurement shows it is worth it, and if the page changes, the result is no price. An LCSC page also carries the price lists of related products, some with the same part number. Only the list under the product code in the page's own address is read.

What is never used: a single price with no quantity, prose (a "frequently asked" block), a price under "similar products", a price range, or any number the model wrote. Two different price lists for the same part, packaging and currency on one page give `ambiguous`.

A whole table is refused, not only its bad rows, when the page calls its prices reference prices, when a unit price is zero, or when a stated line total does not match the quantity times the unit price within rounding (`not-an-offer`). A list that the page attributes to other sellers or to "the market", or that carries another distributor's stock numbers, is not this seller's offer either.

A stated minimum or order step is part of the offer, and it wins over a table that starts lower.

Each offer keeps its proof: the URL, the text or data path it was read from, the reader's name and version, and the hash of the stored page. `--offline` reads the same bytes again and gives the same offers, with no model and no network.

A price that says it includes tax is left out, with the reason `tax-included`. A currency must be stated by code or by an unambiguous symbol. A bare `$` counts as USD only if the page also gives the code, since `$` is used for several currencies.

**D8. Currencies.** An offer in another currency is converted at the European Central Bank's daily reference rate, a public file with 29 currencies. The rates are fetched once a day through `net.ts` under a profile with that one fixed host. The report shows the original amount, the rate's date and the word "converted". If there is no rate, or it is more than four days old, those offers are left out. Four days covers a weekend with a holiday.

**D9. The range.** For each line:

1. *One price per seller.* Offers are grouped by seller, not by page. The same seller found twice (two URLs, or directly and through an aggregator) counts once; the seller's own page or API wins, then the newest. Two shops whose price lists have the same three or more quantity steps, with unit prices in the same proportion at every step (within 2%), count as one seller, listed as `copied-list`: one is reselling from the other's list. The one marked `distributor` stays, or else the cheaper one. Each seller gives the cost of its cheapest order that covers the need.
2. *Bulk-only offers are set aside.* If an offer makes you buy more than twice the need, and costs more than a seller who does not, it is listed as `bulk-only`. Otherwise a full reel would set the top of the range for a 50-piece need.
3. *Outliers are set aside.* With three or more sellers, a cost above three times the median, or below a third of it, is listed as an `outlier`. This catches a price per pack read as a price per piece.
4. *Brokers are shown apart.* `sellers.ts` marks each seller as `distributor`, `broker` or `unknown`. Only distributors and unknown sellers form the range when there is at least one; brokers are listed below it, because a very low broker price often means old or unverified stock.
5. *Low, typical, high.* The lowest, the median and the highest remaining cost. With two sellers the typical cost is the midpoint. With one there is no range: the line shows one figure and the words "1 seller".

For the whole BOM, each of the three is the sum over the lines. So "low" means buying every part at its cheapest seller, which is usually several orders, and the report says that and does not add shipping. Below it, the report gives the real single-order totals: each seller that covers every line, and the closest one that does not, with what it lacks.

**D10. Result, and what each one does.** The typical total is compared with the target. The low total would be optimistic, and the high one would call nearly every board too expensive.

| Result | When | `create` does |
| --- | --- | --- |
| `no-target` | No target is set | Prints the range if there are prices; otherwise nothing |
| `within` | Every line is priced by two or more sellers, and even the high total is at or below the target | Continues |
| `likely` | Every line is priced and the typical total is at or below the target, but the high one is not, or a line has only one seller | Continues |
| `near` | Every line is priced, and the typical total is above the target by no more than `tolerancePct` | Continues, and says by how much |
| `over` | The typical cost of the priced lines alone exceeds the target plus the tolerance | One cost revision, then continues |
| `unknown` | Anything else | Continues, and lists what is missing |

An incomplete estimate can show `over`, because a missing line only adds cost. It can never show `within`, `likely` or `near`. The tolerance is there because prices move daily, and reworking a design over 2% is not worth it.

*The cost revision.* It runs at most once per run (`costTarget.maxRevisions`, default 1, 0 to turn it off), after stage 3 has been committed and before the schematic is scaffolded:

With `--interactive`, which turns the human gates back on, the user sees each proposed swap and its saving and approves or declines the set before it is committed. This is #696's engineer review. Without the flag, the rules below decide alone.

1. The pipeline keeps the committed manifest as the baseline and starts one agent run. Its prompt holds the gap, the lines that cost the most and the rules below.
2. The agent edits `parts.intent.json`, calls `draft_bom`, and calls `finish`.
3. `finish` looks up prices for the new parts and runs the acceptance check in code. Every rule must hold:
   - the manifest validates, and BOM.md is its render (the stage 3 contract);
   - the same refs are fitted, with the same values and categories, and `requirements` is unchanged;
   - each replaced part is no worse than the original in any spec the original states, by the registry comparator of add-structured-part-specs (`compareSpec` in `src/kicad/parts/compare.ts`, part of #641). It reads `category`, `specs` with their test conditions, and the listed alternates from the version 2 manifest. A field it cannot judge, or that the replacement does not state, counts as worse. A part that lacks a spec its category requires is not replaced, because there is nothing to compare with;
   - an IC, a module or a transistor is replaced only by an alternate the baseline manifest already lists for it;
   - no part gains a verification conflict, and every replacement is priced by at least as many sellers as the part it replaces, or by three;
   - with one set of offers and one time, the typical total of the new manifest is lower.
4. If a rule fails, the agent is told which one and may try again within the run's turn limit. If the run ends without passing, the normal rollback restores the baseline.
5. The pipeline goes on to stage 4 in every case.

Ideas the rules do not allow, such as a different MCU or dropping a feature, are design decisions. The agent lists them in its reply and the report shows them as suggestions.

In a terminal, a run that is still `over` asks once: continue (the default), or stop to edit. With no terminal it continues. This is the only place a cost can pause a run, and it pauses only for the user's own choice.

*Resume.* The result is cached under `.copperhead/cache/` by manifest hash and target, so a resumed run does not repeat a revision. On a fresh clone the cache is empty and at most one more revision can run. Once a schematic has symbols, only the estimate is printed.

**D11. Who may see a price.** Every source declares what may be done with its data:

| Source | Kept locally | Committed | Shown to the model |
| --- | --- | --- | --- |
| Shop pages | Page bytes, in the evidence store | Totals only | Yes: public pages the search already reads |
| `lcsc`, `jlcpcb` APIs | Evidence store | Totals only | Yes, as in add-part-research-tools D3 |
| `digikey` API | Private store | Nothing | No |
| Nexar API | Private store, at most 24 hours, then deleted | Nothing | No |
| Supplied offers file | The user's file | Nothing | Only if the file says `"shareWithModel": true` |

DigiKey's agreement forbids disclosing its data to third parties, and a hosted model is one. Nexar forbids redistribution and caps storage at 24 hours, which is why add-part-verification does not use it. That cap does not hurt here, since a price older than 24 hours is not used anyway.

Anything computed from a restricted price is restricted too. So two estimates are made when restricted sources are in use: the *full* one, printed in the terminal, and the *shareable* one, from the other sources alone. Prompts, tool results, transcripts, DECISIONS.md and the cost revision see only the shareable one. If that one is `unknown`, no revision runs, and the report says that the full estimate could not be used for it.

*The private store.* `read_file` and the other file tools can read any file in the project, gitignored or not. So nothing restricted is written inside it: not the responses, not the full estimate, not a cached result. Those go to the user's cache directory, `copperhead/prices/<hash of the project path>/` under `$XDG_CACHE_HOME`, `~/.cache` or `%LOCALAPPDATA%`, readable by that user only. The file tools are confined to the project, so no path they accept leads there, unless the user puts a link to it in the project.

- If the cache directory resolves to a place inside the project, links included, nothing restricted is stored and the report says so. The full estimate is then only printed.
- The run directory and `.copperhead/cache/` hold the shareable estimate only. That file may say that restricted sources were left out, and never what they showed. With only restricted sources it holds no estimate.
- Warnings and errors about a restricted source name the source and the reason, never an amount.
- An offers file is the user's own, and they choose where it lives. If one without `"shareWithModel": true` is inside the project, `parts cost` warns that the agent can read it there.

Lookups happen in two places only: `parts cost` when asked to fetch, and the cost check of a `create` run that has a target and an allowed source. Task 0.2 confirms each source's terms before its code is written.

With no source at all, the run still asks for a target and still steers by it. The result is `unknown`, and the report says what to turn on.

**D12. The agent can ask for the estimate during stage 3.** A read-only tool, `estimate_cost`, gives the shareable range for the manifest as it stands, so the agent does not have to wait for the check to learn that it is over. It is present only when a target is set and there is a source it may see. It changes nothing, so like `check_drift` it needs no unlock. It uses prices already fetched, and says which parts have none.

**D13. The report.** `create` prints it after stage 3, `parts cost` prints it on demand, and `--json` gives the same fields.

```text
Parts cost for 50 boards, no spares, prices read 2027-01-01 09:12 UTC
                          low   typical      high   sellers
  J1  USB4105-GF-A     $135.00  $148.00   $162.00   3
  U1  STM32G031K8T6    $130.00  $142.50   $155.00   3
  U2  TLV75533PDBVR     $30.00   $31.50    $33.00   2
  Total                $295.00  $322.00   $350.00
  Per board              $5.90    $6.44     $7.00
Target $5.00 per board: over by 29% at typical prices.

Low means buying each part at its cheapest seller, which can take several orders.
One order at Seller A covers everything: $295.00.
Left out: J1 at Seller D (bulk-only, 800 pieces), U1 at Seller E (outlier).
3 parts not yet verified. Exchange rates of 2026-12-31 used for 2 sellers.
Not included: PCB, assembly and setup fees, shipping, tax.
```

The prices above are made up. `--sources` adds each seller's quantity, unit price and link. The shareable report goes in the run directory. The full one, when it differs, goes only to the terminal and the private store (D11). The pipeline appends one entry to `docs/DECISIONS.md` with the target, the result, the shareable range, the number of sellers, the time and any swap made for cost. Prices never enter the manifest, BOM.md, `constraints.json` or the verification record.

**D14. `copperhead parts cost`.** `parts cost [--boards N] [--spares P] [--budget AMOUNT] [--web] [--refresh] [--offline] [--price-limit N] [--offers file] [--demand file] [--sources] [--as-of T] [--json]`.

- With no fetch flag it uses prices already stored, makes no request and calls no model. `--refresh` asks the sources whose keys are set. `--web` also searches the web, and first prints which provider receives the part numbers. `--offline` refuses both.
- `--demand` with `--offers` works in an empty directory, with no project and no KiCad. This is #696's standalone checker.
- `--budget` and `--boards` apply to that one report and do not change the config.
- It exits 0 whenever it produced a report, `over` included, and 2 on bad input. A soft target has no failing exit code, so nobody can turn it into a CI gate by accident.

**D15. Data contract (from #696).** The calculator reads two versioned documents. The manifest adapter and the price sources build the same objects in memory, so a project and a pair of files give the same answer.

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
      "seller": "Example Parts A", "via": null, "currency": "USD",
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
| `seller`, `via` | Who sells it, and the aggregator it came through, if any |
| `currency` | An ISO code. Converted by D8 |
| `quantity` | Final demand, spares included. Omitted when unknown, which leaves the line unpriced |
| `sku`, `packaging` on a line | Optional pins. A pinned line matches only that offer |
| Several offers match an unpinned line at one seller | Each is priced, and the cheapest order that covers the need counts for that seller |
| `cap` | The most one order may hold. `null` or missing means no stated cap |
| `multiple`, `fixedFee` | A missing key means unknown: 1 and no fee are assumed, and the offer is marked `rules-assumed` |
| `stock` | `0` is a value. A missing key means unknown |
| Money | Decimal strings with at most six decimal places |

A malformed document is an input error (exit 2). One unusable offer is listed with its reason, and the other lines are still priced.

**D16. Compare with the cart, and change nothing.** The DigiKey and Mouser carts name parts by MPN and leave out some rows, so a cart can buy something other than what was priced. When one of those sellers gives a single-order total, the report lists the parts the cart omits, each quantity that differs (buying 250 when the cart says 200), and that the cart does not fix the packaging. The cart files stay byte-identical.

## Worked example

Target $5.00 per board for 50 boards, so $250.00 for the build, and $275.00 with the 10% tolerance. All sellers and prices are made up, and spares are left out to keep the numbers short.

| Line | Need | Seller A | Seller B | Seller C | Low / typical / high |
| --- | ---: | ---: | ---: | ---: | --- |
| U1 | 50 | $2.60: $130.00 | $2.85: $142.50 | $3.10: $155.00 | $130.00 / $142.50 / $155.00 |
| J1 | 100 | $1.35: $135.00 | $1.48: $148.00 | $1.62: $162.00 | $135.00 / $148.00 / $162.00 |
| U2 | 50 | $0.60: $30.00 | $0.66: $33.00 | none | $30.00 / $31.50 / $33.00 |
| Total | | | | | $295.00 / $322.00 / $350.00 |

Seller D sells J1 only by the reel: 800 at $0.58, so $464.00 for 100 needed. That is `bulk-only` and does not stretch the range. Seller E shows U1 at $14.25, five times the median: an `outlier`.

The typical total is $322.00, or $6.44 per board. That is above $275.00, so the result is `over` and the revision runs. J1 costs the most.

- **Accepted:** the agent finds a connector with the same pin count, pitch, orientation and current rating, at $80.00, $88.00 and $95.00. The total becomes $240.00 / $262.00 / $283.00. Typical is 5% above the target: `near`.
- **Rejected:** the cheaper connector is rated 3 A and the original 5 A. The comparator finds the current rating worse, `finish` names it, and the original stays. The run continues at $6.44 per board and the report says so.
- **Incomplete:** no seller is found for J1. The other lines come to a typical $174.00, which proves nothing, so the result is `unknown` and J1 is named.

## Relation to #696

| Topic | #696 | This change |
| --- | --- | --- |
| Tier search, exact money, stock-covered cost | Defined there | Kept (D4) |
| A range across sellers | Lowest and highest complete basket | Widened: a range per line and for the BOM, with a typical value, plus complete single orders (D9) |
| Where prices come from | One approved source first, others later | Several from the start: shop pages through the web check, then APIs (D6) |
| Standalone use on supplied files | `price estimate` | Kept, as `parts cost --demand --offers` |
| Input documents | Versioned demand and offers | Kept, with fewer required fields (D15) |
| Missing order rules | The offer is not priced | Priced and marked `rules-assumed`; a price with no quantity is refused (D4) |
| Currency | USD only | Converted at a dated reference rate (D8) |
| Cart differences | Shown, cart unchanged | Kept (D16) |
| Early optional budget, per board, kept apart from `budgets` | Proposed | Kept, with flags, storage and rollback behavior defined (D1 to D3) |
| Unverified parts | Unpriced | Priced and counted (D5) |
| Over budget with lines missing | Indeterminate | `over`, when the priced lines alone exceed the target (D10) |
| When over | Options for the engineer to choose from | One revision under fixed rules; the engineer approves it with `--interactive` (D10) |
| Conflicting budget inputs | Rejected | A flag replaces the stored target, and the change is logged (D1, D2) |
| Restricted prices and the model | Kept out of prompts | Same, enforced per source, with a separate shareable estimate (D11) |

This change takes in #696's architecture and is proposed as the one plan for the feature, so that only one is implemented. #696's calculator slice is task group 1 and can start right away.

## Verification

| Area | Cases | Must hold |
| --- | --- | --- |
| Arithmetic | Buying up wins and loses, ties, zero price, fixed fee, fractions of a cent | Matches a brute-force search over bounded random offers |
| Order rules | Minimum, a multiple that skips a tier, cap below the need, unknown rule | Only legal quantities; unknown is never treated as free |
| Stock | 220 in stock for 200 needed with a break at 250; zero; unknown; two lines on one SKU | Stock is counted once; unknown is not zero |
| Pages | Exact part and near misses (`-060`, `PB`); price with no quantity; prose price; two price lists; tax included; bare `$`; changed layout; bot wall | No price is better than a wrong one, and the reason is shown |
| Range | One, two and five sellers; one seller on two pages and through an aggregator; reel-only; pack price; broker | Each seller counts once; one seller is never called a range |
| Currency | Converted, missing rate, old rate | The original amount and rate date are shown |
| Coverage | Missing connector, `dnp`, `noPart`, off-board, conflict, empty BOM | No required part disappears |
| Target | Skip, flag, resume, rollback, no terminal, exactly on the target, within tolerance, incomplete | No hang, no second question, no false `within` or `likely` |
| Revision | Better, worse, unlisted IC, changed refs, out of turns, declined by the user | The baseline survives every rejection |
| Boundaries | `check`, `export`, no credentials, restricted source, error paths, file tools reading every file a run left in the project | No new network call, no disclosed price, identical order files |

## Risks / Trade-offs

- **The model treats the target as a hard limit anyway**, and picks a weaker part. Ratings, requirements and verification are checked by the same code as today, and the live evaluation (task 8.4) compares runs with and without a target.
- **A cheaper part is worse in a way no spec states**, such as quality or lifetime. Every swap is listed in the report and in DECISIONS.md, new parts stay marked UNVERIFIED, and ICs, modules and transistors change only to a listed alternate.
- **With no key, few sellers can be read.** This is the main risk. In the field trial 5 of 20 parts got two or more sellers with the first instructions, and 9 with better ones. So the aggregator API comes first, and the keyless mode is presented as a single-seller estimate.
- **The aggregator's prices cannot steer the model.** Nexar data is restricted (D11), so the cost revision and `estimate_cost` still rest on web pages and LCSC, often one seller per line. The user sees the better range in the terminal. The revision works from the thinner one, or does not run when that one is `unknown`.
- **Two sellers can be far apart.** The outlier rule needs three. With two, the typical cost is a midpoint that may match neither (open question 7).
- **Sites change, and some will object.** A changed page gives no price, not a wrong one. A site that asks is added to the denylist. Terms are checked per site, not only `robots.txt`.
- **Web search costs money and time**, one session per distinct part. Price order, the limit, reuse for 24 hours and reading known pages first keep it down.
- **Another part of copperhead stores a restricted price in the project.** The evidence store of add-part-verification is `.copperhead/evidence/`, inside the project, and its DigiKey responses can carry prices. Task 6.2 does not start until those are kept in the private store or saved without prices.
- **Searching reveals the BOM.** Part numbers go to the model provider's search. The question says so before anything is sent, and it is off without a yes.
- **The low total can mislead.** It may need several orders with separate shipping. The report says so beside the number, and the result uses the typical total.
- **Prices move.** Every report carries its time, offers expire after 24 hours, and the tolerance absorbs small changes.
- **An extra agent run costs turns.** It happens only on `over`, once, and shows as its own row in the cost table.
- **Two open plans for one feature.** #696 is still open. The table above maps it onto this change, so nothing in it is lost if this one goes forward.

## Migration

None. An existing project has no `costTarget` and behaves as before, except that an attended `create` asks its question once. Scripts that drive `create` through a real terminal can pass `--no-budget`.

## Open questions

1. Do reviewers, including #696's author, agree that this change replaces #696 as the plan?
2. Is Nexar acceptable as the first aggregator? After the field trial this blocks task group 4. Its free plan covers 100 matched parts, about two or three boards, and add-part-verification rejected it for a different reason (storage).
3. Should someone ask Supplyframe or Octopart for written permission to read their pages?
4. Should the web question default to yes, as drafted, or to no like `verify.web`?
5. Is the typical total the right one to compare with the target?
6. Are 10% tolerance, one revision and 5 boards the right defaults?
7. When a line has only two sellers and they are more than three times apart, should it still show a typical cost? The field trial had five such lines of 11 at 10 pieces. The alternative is to show both costs and let the line count as `unknown`.
