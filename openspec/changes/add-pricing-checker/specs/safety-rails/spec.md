# safety-rails: Delta Spec

## ADDED Requirements

### Requirement: Price lookups stay inside the network boundary

Prices SHALL be fetched only through the shared egress module, by `parts cost --refresh`, or by the cost check of a `create` run that has a target and a configured source. `check`, `export` and the calculator SHALL NOT be able to reach that code.

#### Scenario: Offline commands

- **WHEN** the import graph of `check`, `export` and `src/costing/` is walked
- **THEN** it contains neither the egress module nor the price source module

#### Scenario: No target, no lookup

- **GIVEN** supplier credentials and no cost target
- **WHEN** `create` runs
- **THEN** it makes no price request

### Requirement: Restricted prices are not disclosed

Each price source SHALL declare whether its prices may be committed and whether they may be shown to a model. Prices that may not be shown, and results derived from them, SHALL NOT appear in prompts, tool results or transcripts. Prices that may not be committed SHALL NOT be written to a tracked file.

#### Scenario: DigiKey basis

- **GIVEN** a target priced on DigiKey offers
- **WHEN** the estimate is over the target
- **THEN** the report is printed in the terminal, no cost revision runs, and no prompt, transcript or tracked file holds a price or the result

### Requirement: Cost does not change orders or gates

Cost data SHALL NOT be written to the parts manifest, BOM.md, the constraint registry or the verification record. It SHALL NOT change an order file or the result of ERC, DRC, drift, verification or `check`.

#### Scenario: The order file is unchanged

- **GIVEN** the same manifest with and without a cost target
- **WHEN** `copperhead export bom` runs for each supplier
- **THEN** the files are byte-identical
