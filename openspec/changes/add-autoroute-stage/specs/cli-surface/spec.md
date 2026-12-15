# cli-surface delta spec

## ADDED Requirements

### Requirement: `doctor` reports router availability

`copperhead doctor` SHALL report whether the board router can run: whether KiCad's `pcbnew` module imports with Specctra export and import, whether a Java runtime of the required version is present, and whether the autorouter jar is configured and found. Each missing piece SHALL carry an install hint. A missing router SHALL be reported as optional, and SHALL NOT make `doctor` exit non-zero.

#### Scenario: Doctor on a machine without Java (AC-24.26)

- **WHEN** `copperhead doctor` runs where KiCad is installed but Java is not
- **THEN** it reports `pcbnew` Specctra support present, Java missing with an install hint, the router as unavailable and optional, and its exit code is unaffected by the router

### Requirement: `copperhead route` routes from the command line

`copperhead route` SHALL route the configured board through the board router, calling no model and reaching no network. It SHALL write the board only with `--write`, and only when the route left fewer unrouted connections and added no DRC finding. With `--json` it SHALL print the outcome, the unrouted counts and connections left, the copper added, the findings added and the router identity. It SHALL exit 0 only for a full, clean route, and 2 when no router can run.

#### Scenario: Report without writing (AC-24.28)

- **WHEN** `copperhead route --json` runs on a placed board with a router available
- **THEN** it prints the route's outcome and router identity, and the board's bytes are unchanged

#### Scenario: Write a clean route (AC-24.28)

- **WHEN** `copperhead route --write` runs and the route adds no DRC finding
- **THEN** the board holds the new copper, and every earlier byte is kept

#### Scenario: Clean is judged finding by finding (AC-24.28)

- **WHEN** a board already has a dangling track, and the route joins it but leaves a new dangling track elsewhere
- **THEN** the route counts as adding a finding: `--write` does not write it, and the command exits 1; findings the board had before routing, and still has, change neither

#### Scenario: ERC is reported with a write (AC-24.28)

- **WHEN** `copperhead route --write --json` runs on a project whose configured schematic has ERC findings
- **THEN** the output and the run's transcript carry the schematic's ERC result, and the route is written or not on its DRC alone

### Requirement: `check` never routes

`copperhead check` (and `verify`) SHALL NOT run the board router, start a Java process, or write tracks, whatever the router's availability. Its unrouted count SHALL be reported as before.

#### Scenario: Check on an unrouted board with a router installed (AC-24.27)

- **WHEN** `check` runs on a placed, unrouted board on a machine where the router is available
- **THEN** no router or Java process starts, the board's bytes are unchanged, and DRC reports the unrouted count beside the result
