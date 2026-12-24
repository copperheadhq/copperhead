## ADDED Requirements

### Requirement: Independent parts estimate

The checker SHALL accept caller-supplied BOM demand and normalized observations without requiring a KiCad or Copperhead project. The calculation SHALL have no filesystem, network, credential, wall-clock or model dependency.

#### Scenario: Equivalent caller inputs

- **GIVEN** the same demand, observations and evaluation time from a standalone file and a BOM integration
- **WHEN** both are evaluated
- **THEN** the estimates and missing reasons agree

### Requirement: Separate nominal and stock-covered costs

For explicitly supported offers the checker SHALL evaluate legal quantities across all-units price tiers and known fixed line fees. It SHALL report the lowest exact expenditure and the lowest expenditure covered by reported stock separately.

#### Scenario: Discount requires more inventory

- **GIVEN** demand of 200 units, stock of 220 and tiers of $0.20 from 1 and $0.15 from 250 with single-unit ordering and zero fees
- **WHEN** the checker evaluates the order
- **THEN** it reports a nominal $37.50 for 250 with 30 short and a stock-covered $40.00 for 200

#### Scenario: Ordering details are missing

- **GIVEN** a published unit price and MOQ but no evidence of order increment
- **WHEN** the checker evaluates that observation
- **THEN** it may display a cited listed price and reports a missing order rule instead of contributing an order total

### Requirement: Cited and comparable USD estimates

The report SHALL identify source, observation time, quantity and pricing scope. It SHALL compute a range only over complete comparable baskets with the same build and basis. A single comparable basket SHALL produce a point estimate. Incomplete coverage SHALL identify the missing required lines and shall not support a complete budget verdict.

#### Scenario: Range spans a target

- **GIVEN** two comparable complete stock-covered baskets estimated at $40 and $44 and a build target of $42
- **WHEN** the report is rendered
- **THEN** it labels $40–$44 as an observed parts estimate and identifies which basket is within budget

#### Scenario: Purchased connector is unpriced

- **GIVEN** one quoted line and one required connector with no estimate
- **WHEN** no supplier basket covers both
- **THEN** it shows one of two lines priced, gives the reason for the connector, and classifies the budget as indeterminate

### Requirement: Estimate the BOM at creation time

After a validated BOM settles and before schematic generation, the integration SHALL pass required demand to the checker before cart exclusions. Pricing SHALL preserve cart outputs and verification records and SHALL add no network path to `check` or `export bom`.

#### Scenario: Cart filter omits a required part

- **GIVEN** a DNP reference, a purchased off-board connector without an MPN, and a priced fitted component
- **WHEN** Copperhead estimates the new BOM
- **THEN** the DNP reference creates no demand and the connector remains in coverage as unpriced

### Requirement: Collect a budget and assess design choices

An attended `create` run SHALL allow a user to enter or skip a parts budget before stage one. A headless run SHALL accept an explicit target and SHALL never block on a prompt. Part selection SHALL use the same checker to compare eligible alternatives against the same evidence context and build budget.

#### Scenario: Cheaper part violates a design constraint

- **GIVEN** a complete estimate over budget and a lower-priced part with incompatible pin functions
- **WHEN** Copperhead compares alternatives
- **THEN** it rejects the incompatible candidate and presents the unresolved cost decision for engineer review

#### Scenario: Continue an interrupted design

- **GIVEN** a user supplied a per-board target and build count before the first stage
- **WHEN** the run resumes
- **THEN** it uses the saved intent without asking again and reports missing price evidence where applicable
