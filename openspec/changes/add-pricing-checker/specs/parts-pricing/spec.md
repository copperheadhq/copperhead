# parts-pricing: Delta Spec

## ADDED Requirements

### Requirement: Prices come from several sellers

For each distinct part the system SHALL look for prices at several sellers, from product pages found by web search when the user allows it, and from seller or aggregator APIs whose keys are set. It SHALL say for every line how many sellers were used, and SHALL NOT call the price of one seller a range.

#### Scenario: No supplier keys

- **GIVEN** no supplier credentials and web prices allowed
- **WHEN** a part is priced
- **THEN** pages at different sellers are searched for and read, and each usable one adds a seller

#### Scenario: Only one seller can be read

- **GIVEN** a part for which four sites refuse the download and one gives price breaks
- **WHEN** the report is printed
- **THEN** the line shows one figure marked as 1 seller, and `--sources` lists why each other site gave nothing

#### Scenario: The finder leaves LCSC out

- **GIVEN** a part whose manifest entry has an LCSC number
- **WHEN** its prices are looked up on the web
- **THEN** the LCSC page is downloaded directly, whether or not the finder names it

#### Scenario: A site known to refuse

- **WHEN** the finder proposes a page on a site listed as refusing, or on a marketplace
- **THEN** it is not downloaded, and it is listed as `known-to-refuse` or `marketplace`

#### Scenario: The search limit is reached

- **GIVEN** 40 distinct parts and a limit of 25 searches
- **WHEN** prices are looked up
- **THEN** the parts likely to cost the most are searched first, the rest are listed as `not-looked-up`, and the next run continues with them

### Requirement: The model only finds pages

The price finder SHALL return page URLs and nothing else. It SHALL be given the part number, the maker and supplier numbers, and SHALL NOT be given the quantity, the target or any price. Every price SHALL be read by code from the bytes it downloaded.

#### Scenario: The model states a price

- **WHEN** the finder's answer holds a price beside a URL
- **THEN** the answer is refused and asked for once more, and the price is not used

#### Scenario: Replay without a network

- **GIVEN** stored pages and rates from an earlier run
- **WHEN** the estimate is repeated with `--offline` and the same evaluation time
- **THEN** it is identical, with no model call and no request

### Requirement: A price is used only when it is proven

A page price SHALL be used only if the page is about exactly this part number and states the price with its quantity and currency. Prose, a price with no quantity, a price under other products and a tax-included price SHALL NOT be used. Two different price lists for one part, packaging and currency SHALL give `ambiguous`.

#### Scenario: One price with no quantity

- **GIVEN** a page whose structured data says $1.40 with no quantity, and whose price table starts at $2.19 for 1
- **WHEN** it is read
- **THEN** the table is used and the $1.40 is ignored

#### Scenario: A neighbouring part

- **GIVEN** a page for `USB4105-GF-A-060`
- **WHEN** prices for `USB4105-GF-A` are read
- **THEN** the page gives no offer, with the reason `not-this-part`

#### Scenario: Two products with one part number

- **GIVEN** an LCSC page for `AO3400A` that also lists another product code with the part number `AO3400A`
- **WHEN** it is read
- **THEN** only the price list under the page's own product code is used

#### Scenario: Prices that are not an offer

- **GIVEN** a page whose table says $0.24 for 1 and $0.00 for 25 and is marked for reference only
- **WHEN** it is read
- **THEN** no row of it is used, and the reason is `not-an-offer`

#### Scenario: A minimum above the first price break

- **GIVEN** a page with a price from 1 piece that states a minimum and a step of 100
- **WHEN** a need of 10 is priced
- **THEN** the order is for 100 pieces

#### Scenario: A site changes its layout

- **WHEN** a site reader finds data in a shape it does not know
- **THEN** that site gives no price, and the reason is listed

### Requirement: Sites that forbid automated reading are respected

Price lookups SHALL obey `robots.txt`, the built-in denylist and the configured one, SHALL identify copperhead honestly, and SHALL NOT retry a refusal under another identity. Sites whose terms bar automated reading SHALL be on the denylist unless written permission is recorded.

#### Scenario: An aggregator page

- **WHEN** the finder proposes a Findchips or Octopart page
- **THEN** it is not downloaded, and the reason names the site's terms

#### Scenario: A bot wall

- **WHEN** a site answers 403
- **THEN** it is not asked again in that run, and it is listed as `http-403`

### Requirement: The cheapest legal order is found at each seller

For each seller the calculator SHALL choose the lowest total cost over every price tier, using quantities that meet the need, the minimum, the multiple and the cap. A tie SHALL go to the smaller quantity. The range SHALL use the lowest cost that reported stock covers. Unstated order rules SHALL be assumed to be a multiple of 1 and no fee, and marked.

#### Scenario: Buying more costs less

- **GIVEN** a need of 200, stock of 220, and tiers of $0.20 from 1 and $0.15 from 250
- **WHEN** the line is priced
- **THEN** the lowest cost is $37.50 for 250, and the cost used in the range is $40.00 for 200

#### Scenario: The order multiple is not stated

- **GIVEN** a page with price breaks and a minimum, and no multiple
- **WHEN** the line is priced
- **THEN** the offer is used and marked `rules-assumed`

### Requirement: The range is not distorted

Each seller SHALL count once per line, however many pages or aggregators show it. Two shops with the same quantity steps and prices in one constant proportion SHALL count as one seller. Reel-only offers that cost more than a smaller order, costs more than three times or less than a third of the median of three or more sellers, and brokers where another seller exists SHALL be listed and left out of the range. The typical cost SHALL be the median.

#### Scenario: Three sellers

- **GIVEN** costs of $135.00, $148.00 and $162.00 for one line
- **WHEN** the range is made
- **THEN** it is $135.00 low, $148.00 typical and $162.00 high, from 3 sellers

#### Scenario: A reel for a small need

- **GIVEN** a need of 100, and a seller offering only reels of 800 at a total of $464.00
- **WHEN** the range is made
- **THEN** that offer is listed as `bulk-only`, and the high cost stays $162.00

#### Scenario: The same seller twice

- **GIVEN** one seller found on its own page and through an aggregator
- **WHEN** the range is made
- **THEN** it counts as one seller, and its own page is used

#### Scenario: A copied price list

- **GIVEN** two shops with the same six quantity steps, one 13% below the other at every step
- **WHEN** the range is made
- **THEN** they count as one seller, and the other is listed as `copied-list`

### Requirement: The BOM range says what it means

The BOM's low, typical and high totals SHALL be the sums over its lines. The report SHALL say that the low total can need several orders, and SHALL list separately the total of each seller that covers every line. It SHALL state the build size, spares, coverage and unverified parts, and that PCB, assembly, setup fees, attrition, shipping and tax are not included.

#### Scenario: One seller covers the board

- **GIVEN** three sellers, of which only Seller A has every part
- **WHEN** the report is printed
- **THEN** it shows the BOM range and, separately, Seller A's total for one order

### Requirement: Currencies are converted openly

An offer in another currency SHALL be converted at a dated public reference rate, and the report SHALL show the original amount and the rate's date. An offer with no rate, or a rate more than four days old, SHALL NOT be used.

#### Scenario: A site answers in euros

- **GIVEN** a target in USD and a page with prices in EUR
- **WHEN** the line is priced
- **THEN** the cost is converted, marked as converted, and the euro amount is shown with `--sources`

### Requirement: Every required part is counted

Demand SHALL come from the parts manifest before any order filter. A required part without a usable price SHALL stay in the report as unpriced, with a reason. Parts marked `dnp` or `noPart` SHALL create no demand. Unverified parts SHALL be priced and counted as unverified.

#### Scenario: A part the cart leaves out

- **GIVEN** a fitted connector with no MPN and no LCSC number, and a `dnp` resistor
- **WHEN** the BOM is estimated
- **THEN** the connector is listed as unpriced with `no-part-number`, and the resistor creates no demand

#### Scenario: A part number in conflict

- **GIVEN** a part whose verification status is CONFLICT
- **WHEN** the BOM is estimated
- **THEN** it is unpriced with `identity-conflict`

### Requirement: The calculation is pure, exact and dated

The calculator SHALL take demand, offers, rates, a target and an evaluation time as values and SHALL give the same result for the same inputs. It SHALL NOT use files, a network, a clock, a provider or floating point for money. An offer more than 24 hours old SHALL NOT be used.

#### Scenario: A stale price

- **GIVEN** an offer read 30 hours before the evaluation time
- **WHEN** the line is priced
- **THEN** the offer is left out with `stale`, giving its age

#### Scenario: Same inputs, same result

- **GIVEN** the same demand, offers, rates, target and evaluation time
- **WHEN** they are evaluated from a project and from standalone files
- **THEN** the estimates are identical

### Requirement: Cart differences are shown

When a seller's single-order total is shown and copperhead writes a cart for that seller, the report SHALL list required parts the cart omits, quantities that differ, and that a cart naming parts by MPN does not fix the packaging. It SHALL NOT change the cart file.

#### Scenario: The priced quantity is larger

- **GIVEN** a line priced at 250 pieces where the cart file says 200
- **WHEN** the report is printed
- **THEN** it names the line and both quantities, and the cart file is unchanged
