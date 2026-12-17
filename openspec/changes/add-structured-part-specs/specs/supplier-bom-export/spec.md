# supplier-bom-export — Delta Spec

## ADDED Requirements

### Requirement: The export reads the parts manifest

_Supersedes, for a repo with a manifest, "BOM.md is the sole input" from `add-supplier-bom-export` and "The supplier export reads the rendered BOM as parts only" from `structured-part-selection`. Stated as ADDED because neither is in a main spec yet._

`export bom` SHALL read parts from `docs/parts.intent.json` when it parses, and SHALL refuse as drift while BOM.md differs from its render. Without a manifest it SHALL read BOM.md as before and print a note naming `copperhead parts import`. An existing manifest that does not parse SHALL refuse the export and SHALL NOT fall back to BOM.md. A version 1 manifest SHALL export exactly the rows its render gives. The CSV formats SHALL NOT change.

#### Scenario: BOM.md-only repo

- **WHEN** a repo has BOM.md and no manifest and `export bom --supplier digikey` runs
- **THEN** the CSV is the one the previous release wrote and stderr carries a note naming `parts import`

#### Scenario: Hand-edited render

- **WHEN** a manifest exists and BOM.md has been edited by hand
- **THEN** the export exits non-zero naming the drift and telling the user to edit the manifest and run `copperhead parts render`

#### Scenario: Invalid manifest

- **WHEN** `docs/parts.intent.json` exists and is not valid JSON
- **THEN** the export exits non-zero with the parse finding and writes no CSV

### Requirement: Version 2 part data gates the export

With a version 2 manifest, `export bom` SHALL refuse while any part-data error exists, whatever the flags, and SHALL refuse while any required field is missing unless `--allow-incomplete` is given, in which case it SHALL print one `INCOMPLETE (--allow-incomplete)` warning per gap and export. `--json` SHALL carry each part's structured record (category, manufacturer, MPN, suppliers, alternates, specs with their parsed values).

#### Scenario: Gaps refuse, then export with the flag

- **WHEN** a version 2 manifest lacks alternates for R1 and `export bom --supplier jlcpcb` runs, then runs again with `--allow-incomplete`
- **THEN** the first exits non-zero listing `R1: no "alternates"`; the second exits 0, warns `INCOMPLETE (--allow-incomplete): R1: no "alternates"…`, and writes the same CSV the BOM.md export wrote

#### Scenario: Errors are never skipped

- **WHEN** a part's `specs` has a misspelled key and the export runs with `--allow-incomplete`
- **THEN** it exits non-zero naming the key and the nearest known key, saying `--allow-incomplete` does not skip it

#### Scenario: create stage 6 never fails on part data

- **WHEN** `create` reaches stage 6 with a manifest that has gaps or errors
- **THEN** the stage does not fail; with gaps only, `outputs/jlcpcb-bom.csv` is written; with any error it is not, an earlier one is removed, and the errors are printed

#### Scenario: create stage 6 with an unreadable manifest

- **WHEN** `create` reaches stage 6 and `docs/parts.intent.json` exists but does not parse, beside a valid BOM.md
- **THEN** the stage does not fail, no `outputs/jlcpcb-bom.csv` is written from BOM.md, an earlier one is removed, and the parse error is printed

### Requirement: Order lines are derived from entries

With a version 2 manifest, `export bom` SHALL group resolved entries into order lines by MPN key (and, for JLCPCB, LCSC number, footprint and the value as written, since a JLCPCB line has one Footprint and one Comment) and SHALL derive each line's quantity from its fitted refdes; no quantity SHALL be read from the manifest. The MPN key of D15 SHALL apply to a version 2 manifest only: a version 1 manifest and a BOM.md without one SHALL group as before. The not-fitted marker SHALL be honoured only in a version 2 render; a hand-written DNP column SHALL NOT remove a part from an order. An entry with `"dnp": true` SHALL keep its full part data, SHALL appear in no supplier CSV, and SHALL be listed in `--json` as not fitted. `--json` SHALL carry `manifestSha256`, each line with its refdes, and each alternate's per-field comparison (match, mismatch or unknown).

#### Scenario: DNP part is not ordered

- **WHEN** R7 has `"dnp": true` and shares its component with R5 and R6
- **THEN** the DigiKey CSV orders that MPN for R5 and R6 only and `--json` lists R7 as not fitted

#### Scenario: Cross-component error refuses the export

- **WHEN** two components share an LCSC number but have different MPNs and the export runs with `--allow-incomplete`
- **THEN** it exits non-zero naming both components and their refdes and writes no CSV
