# docs-memory: Delta Spec

## ADDED Requirements

### Requirement: Build conditions in the parts manifest

A version 2 manifest's `requirements` MAY carry `rails` (name to `{nominal, max, nets}`), `capacitorVoltageMargin` (a number, default 1.5) and `assembly` (`jlcpcb`), and a component MAY carry `rails` (a list of rail names) and `tempRangeConditions` (a conditional range that is shown, never compared). A rail a component names that `requirements.rails` does not define SHALL be a finding naming both. The version 2 BOM.md render SHALL show each part's temperature range.

#### Scenario: Unknown rail

- **WHEN** C5 names the rail `VSYS` and `requirements.rails` defines only `3V3` and `VBUS`
- **THEN** the manifest check reports C5 naming `VSYS` and the defined rails
