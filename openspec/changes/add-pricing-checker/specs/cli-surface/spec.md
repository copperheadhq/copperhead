# cli-surface: Delta Spec

## ADDED Requirements

### Requirement: Budget flags on create

`copperhead create` SHALL accept `--budget <amount>`, `--boards <n>`, `--web-prices` and `--no-budget`. An invalid value, or `--budget` together with `--no-budget`, SHALL exit with an error before any model call.

#### Scenario: Invalid amount

- **WHEN** the user runs `copperhead create --brief b.md --budget -5`
- **THEN** it exits non-zero naming the flag, and no model is called and no file is changed

### Requirement: The parts cost command

`copperhead parts cost` SHALL print an estimate, using a model only to find pages when `--web` is given. It SHALL make no request unless `--refresh` or `--web` is given, SHALL work outside a project with `--demand` and `--offers`, and SHALL exit 0 whenever it produced a report, including one over the target, and 2 on invalid input.

#### Scenario: Over the target is not a failure

- **GIVEN** an estimate above the target
- **WHEN** `copperhead parts cost` runs
- **THEN** it reports `over` and exits 0

#### Scenario: Outside a project

- **GIVEN** an empty directory with a demand file and an offers file
- **WHEN** `copperhead parts cost --demand demand.json --offers offers.json` runs
- **THEN** it prints the estimate with no KiCad, credentials or network

#### Scenario: Searching the web

- **WHEN** `copperhead parts cost --web` runs
- **THEN** it first prints which provider receives the part numbers, then the range with its seller counts

#### Scenario: A one-off board count

- **WHEN** `copperhead parts cost --boards 500` runs in a project whose target is for 50 boards
- **THEN** the report is for 500 boards, and the config is unchanged
