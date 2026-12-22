# supplier-bom-export — Delta Spec

## ADDED Requirements

### Requirement: Supplier-format BOM export
`copperhead export bom --supplier <jlcpcb|digikey|mouser>` SHALL read BOM.md and write a CSV in the named supplier's upload format: JLCPCB assembly CSV (Comment, Designator, Footprint, LCSC Part #), or DigiKey/Mouser cart CSV (MPN, manufacturer, quantity, customer reference). The export SHALL be deterministic and make zero LLM and zero network calls.

#### Scenario: JLCPCB export from fixture BOM
- **WHEN** `export bom --supplier jlcpcb` runs on the fixture repo
- **THEN** a CSV is written whose header and rows match the JLCPCB assembly format, with designators grouped per line

#### Scenario: DigiKey export carries quantities
- **WHEN** `export bom --supplier digikey --boards 5` runs
- **THEN** each CSV row's quantity equals the computed order quantity for five boards, and each row carries the MPN and manufacturer from BOM.md

### Requirement: Quantity arithmetic
Order quantity per line SHALL be `ceil(perBoardCount × boards × (1 + spares/100))` with `--boards` defaulting to 1 and `--spares` defaulting to 10, and SHALL be raised to `perBoardCount × boards + 2` for passive lines (footprint prefixes `R_`, `C_`, `L_`) when the percentage yields less.

#### Scenario: Spares percentage applied
- **WHEN** a line has 4 parts per board and `--boards 10 --spares 10` is passed
- **THEN** the exported quantity is 44

#### Scenario: Passive minimum applied
- **WHEN** a passive line has 1 part per board and `--boards 1 --spares 10` is passed
- **THEN** the exported quantity is 3

### Requirement: Unorderable rows are excluded and reported
Rows lacking an orderable part number and rows flagged `UNVERIFIED` SHALL be excluded from supplier files and listed in a warnings footer printed to stderr and appended as CSV comments where the format permits. `--include-unverified` SHALL include `UNVERIFIED` rows (but never rows with no part number) and still report them.

#### Scenario: Missing MPN excluded
- **WHEN** BOM.md contains a row without an MPN and `export bom --supplier mouser` runs
- **THEN** the row is absent from the CSV and named in the warnings output

#### Scenario: --include-unverified opts in
- **WHEN** the same export runs with `--include-unverified` and BOM.md has an `UNVERIFIED` row with an MPN
- **THEN** the row appears in the CSV and is still named in the warnings output

### Requirement: An LCSC number orders a part on the JLCPCB BOM
The orderable part number SHALL be the MPN on a DigiKey or Mouser cart, and the MPN or an LCSC number (C and digits) on the JLCPCB assembly BOM. A row with an LCSC number and no MPN SHALL stay on the JLCPCB BOM and be named in a notice.

#### Scenario: LCSC-only row stays on the JLCPCB BOM
- **WHEN** BOM.md contains a row whose MPN cell is a placeholder and whose LCSC cell holds an LCSC number, and `export bom --supplier jlcpcb` runs
- **THEN** the row is on the JLCPCB CSV with that LCSC number, a notice names it, and a `--supplier digikey` or `--supplier mouser` export excludes it as having no MPN

#### Scenario: A note in the LCSC cell orders nothing
- **WHEN** a row has no MPN and its LCSC cell says `pending`
- **THEN** the JLCPCB export excludes it as having no MPN and names it in the warnings output

### Requirement: A placeholder is no value
A placeholder cell (a run of dashes, `N/A`, `TBD`, `TBA`, `TBC`, `TODO`, `none`, a run of `?`, `UNVERIFIED`) SHALL count as no value in the MPN, Footprint and LCSC columns.

#### Scenario: Placeholder is never a part number
- **WHEN** a row's MPN or LCSC cell is a placeholder such as `--` or `N/A`
- **THEN** no supplier file carries that placeholder as a part number

### Requirement: Part identity on a supplier line
Each supplier line SHALL carry one part. On the JLCPCB BOM, rows SHALL group by Comment, Footprint and LCSC number, or by Comment, Footprint and MPN when the LCSC cell holds no LCSC number; on a DigiKey or Mouser cart, by MPN. MPNs SHALL compare case-insensitively.

#### Scenario: Different parts without an LCSC number stay apart
- **WHEN** two rows share Value and Footprint, have different MPNs and a blank LCSC cell, and `export bom --supplier jlcpcb` runs
- **THEN** they are on separate JLCPCB lines and a notice names each row's MPN

#### Scenario: A shared note does not join different parts
- **WHEN** the LCSC cells of those two rows both say `pending`
- **THEN** they are still on separate JLCPCB lines, and the notice names each row's MPN and what its LCSC cell says

#### Scenario: Case does not split a part
- **WHEN** two rows give one MPN in different case and `export bom --supplier digikey` runs
- **THEN** they are one cart line

### Requirement: Cells are read without markdown decoration
MPN, Footprint and LCSC cells SHALL be read without markdown decoration: a link reads as its text, and backticks and emphasis wrapping the cell are dropped.

#### Scenario: Decorated part number
- **WHEN** one row's MPN is in backticks and another gives the same MPN plain
- **THEN** they are one part, written plain

### Requirement: LCSC cells are read as LCSC numbers
An LCSC cell holding exactly one LCSC number SHALL be written and compared as that number, uppercased, whether it stands beside a note, as a link's text or in a product URL; a number in parentheses counts only when there is none outside them. Any other text SHALL be written as it is.

#### Scenario: Number beside a note
- **WHEN** an LCSC cell says `C15850 (same as C3)`
- **THEN** it is read as `C15850`

#### Scenario: Number in a product URL
- **WHEN** an LCSC cell is `https://www.lcsc.com/product-detail/Chip-Resistor_C25804.html`
- **THEN** it is read as `C25804`

#### Scenario: Two numbers
- **WHEN** an LCSC cell says `C98220 or C25804`
- **THEN** the JLCPCB file carries that text unchanged and a notice says the row has no LCSC number

### Requirement: Contradictions in BOM.md are reported, never repaired
The export SHALL warn, without editing BOM.md, when one LCSC number is given for different MPNs, when one MPN has different LCSC numbers, when an MPN's LCSC number is missing on some rows only, and when rows on one cart line name different manufacturers.

#### Scenario: One LCSC number on different MPNs
- **WHEN** two rows carry the same LCSC number and different MPNs
- **THEN** the JLCPCB export warns that the LCSC number is given for different MPNs, naming both rows

#### Scenario: One MPN with different LCSC numbers
- **WHEN** two rows carry the same MPN and different LCSC numbers
- **THEN** the JLCPCB export warns that the MPN has different LCSC numbers, naming both rows

#### Scenario: LCSC number missing on some rows
- **WHEN** one row of an MPN has an LCSC number and another has none
- **THEN** the JLCPCB export names the row without one and the number the other row has

#### Scenario: One MPN from different manufacturers
- **WHEN** two rows carry the same MPN and different manufacturers, and `export bom --supplier digikey` runs
- **THEN** the export warns that they disagree, naming both

### Requirement: BOM.md is the sole input
The export SHALL be produced from BOM.md, not from the schematic, and SHALL refuse with a drift hint when `check`-level BOM drift is detectable from the parsed tables.

#### Scenario: Drifted BOM refuses to export
- **WHEN** BOM.md disagrees with the schematic and `export bom` runs
- **THEN** the command exits non-zero telling the user to run `check` and resolve drift before ordering
