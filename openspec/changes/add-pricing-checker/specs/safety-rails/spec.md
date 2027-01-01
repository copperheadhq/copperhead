# safety-rails: Delta Spec

## ADDED Requirements

### Requirement: Price lookups stay inside the network boundary

Prices and exchange rates SHALL be fetched only through the shared egress module, by `parts cost` when asked to fetch, or by the cost check of a `create` run that has a target and an allowed source. `check`, `export` and the calculator SHALL NOT be able to reach that code.

#### Scenario: Offline commands

- **WHEN** the import graph of `check`, `export` and `src/costing/` is walked
- **THEN** it contains neither the egress module nor the price source module

#### Scenario: No target, no lookup

- **GIVEN** supplier credentials and no cost target
- **WHEN** `create` runs
- **THEN** it makes no price request and sends no part number to a search

### Requirement: Restricted prices are not disclosed

Each price source SHALL declare whether its prices may be committed and whether they may be shown to a model. Prices that may not be shown, and results derived from them, SHALL NOT appear in prompts, tool results or transcripts. Prices that may not be committed SHALL NOT be written to a tracked file. Prices that may not be shown to a model, and results derived from them, SHALL NOT be written by copperhead to any file inside the project, gitignored or not.

#### Scenario: Restricted and open sources together

- **GIVEN** prices from shop pages and from the DigiKey API
- **WHEN** the estimate is made
- **THEN** the terminal shows the range from both, and prompts, transcripts and tracked files hold only the one made without DigiKey

#### Scenario: Only restricted sources

- **GIVEN** prices from the DigiKey API alone, and an estimate over the target
- **WHEN** the check finishes
- **THEN** the report is printed in the terminal, no cost revision runs, and no prompt, transcript or tracked file holds a price or the result

#### Scenario: The agent looks for the full report

- **GIVEN** a finished run that used prices from a restricted source
- **WHEN** a later agent run reads or searches any file in the project, the run directory included
- **THEN** it finds no restricted price and no result derived from one

#### Scenario: The cache directory is inside the project

- **GIVEN** a user cache directory that resolves to a place inside the project
- **WHEN** a restricted source is used
- **THEN** its prices are used for the printed report, nothing restricted is stored, and the report says so

### Requirement: Cost does not change orders or gates

Cost data SHALL NOT be written to the parts manifest, BOM.md, the constraint registry or the verification record. It SHALL NOT change an order file or the result of ERC, DRC, drift, verification or `check`.

#### Scenario: The order file is unchanged

- **GIVEN** the same manifest with and without a cost target
- **WHEN** `copperhead export bom` runs for each supplier
- **THEN** the files are byte-identical
