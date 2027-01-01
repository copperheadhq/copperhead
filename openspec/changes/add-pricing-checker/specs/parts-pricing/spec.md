# parts-pricing: Delta Spec

## ADDED Requirements

### Requirement: The calculator is pure and exact

The calculator SHALL take demand, offers, a target and an evaluation time as values, and SHALL give the same result for the same inputs. It SHALL NOT use files, a network, a clock, a provider or KiCad code, and SHALL NOT use floating point for money.

#### Scenario: Same inputs, same result

- **GIVEN** the same demand, offers, target and evaluation time
- **WHEN** they are evaluated from a project and from standalone files
- **THEN** the estimates are identical

### Requirement: The cheapest legal order is found

For each line the calculator SHALL choose the lowest total cost over every price tier, using quantities that meet the demand, the minimum, the multiple and the cap. A tie SHALL go to the smaller quantity. It SHALL report separately the lowest cost that reported stock covers.

#### Scenario: Buying more costs less

- **GIVEN** a need of 200, stock of 220, and tiers of $0.20 from 1 and $0.15 from 250
- **WHEN** the line is priced
- **THEN** the lowest cost is $37.50 for 250, and the lowest cost covered by stock is $40.00 for 200

#### Scenario: A reel does not pay off

- **GIVEN** the same need and an offer of $0.14 with a minimum of 1,000
- **WHEN** the line is priced
- **THEN** that offer costs $140.00 and is not chosen

#### Scenario: An order rule is missing

- **GIVEN** an offer whose order multiple is not stated
- **WHEN** the line is priced
- **THEN** its price is shown as a reference, and the line is unpriced with the reason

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

### Requirement: Offers match exactly, are fresh and name their source

An offer SHALL be used only when its part number, manufacturer where known, packaging where pinned, currency and supplier match the line, and it is at most 24 hours old at the evaluation time. Every priced line SHALL show its supplier, SKU, source and time. One total SHALL NOT mix suppliers.

#### Scenario: A stale price

- **GIVEN** an offer read 30 hours before the evaluation time
- **WHEN** the line is priced
- **THEN** it is unpriced with `stale`, giving the age

#### Scenario: Currency fallback

- **GIVEN** a supplier that answers in EUR
- **WHEN** the line is priced
- **THEN** the offer is not used and nothing is converted

### Requirement: The estimate says what it leaves out

The report SHALL state the build size, the supplier, the coverage, the number of unverified and extended parts, and that PCB, assembly and setup fees, attrition, shipping and tax are not included.

#### Scenario: Extended parts on a JLCPCB build

- **GIVEN** two distinct extended parts
- **WHEN** the report is printed
- **THEN** it gives the count and says their setup fees are not in the total
