# create-pipeline: Delta Spec

## ADDED Requirements

### Requirement: Recorded datasheet pinout

A parts manifest entry MAY carry a `pinout` record: a map from pad number to a role (`signal`, `gnd`, `power` or `nc`) and an optional pin name, plus a `source` giving a repo-relative datasheet file, a page and a verbatim quote from its pin table. A malformed record SHALL be a validator finding naming the refdes and the field. An entry without `pinout` SHALL validate exactly as it does without this requirement.

#### Scenario: Entry without a pinout is unchanged

- **WHEN** a manifest that validates clean today gains no `pinout` on any entry
- **THEN** `draft_bom` reports the same result and renders the same BOM.md

#### Scenario: Malformed record is a finding

- **WHEN** the entry for `Y1` gives a `pinout` whose pad `2` has role `ground`
- **THEN** validation reports a finding naming `Y1`, pad `2` and the allowed roles `signal`, `gnd`, `power`, `nc`

### Requirement: Pinout citation is checked offline

The validator SHALL check a `pinout` citation without the network: the cited file SHALL exist inside the repo, and the quote, compared case-insensitively with whitespace runs collapsed, SHALL occur in the file's text (the file itself when it is text, else the `.txt` file beside it). A missing file or an absent quote SHALL be a finding; a PDF with no text beside it SHALL be a warning, not a finding.

#### Scenario: Quote found in the extracted text

- **WHEN** `Y1` cites `.copperhead/datasheets/TSX-3225.pdf` with quote `Terminal #2, #4: GND`, and the `.pdf.txt` beside it holds `TERMINAL #2,   #4: GND`
- **THEN** the citation passes, since case and runs of whitespace are ignored and every other character matches

#### Scenario: Quote not in the datasheet

- **WHEN** the quote does not occur in the cited file's text
- **THEN** validation reports a finding naming `Y1`, the file and the quote

#### Scenario: Unreadable citation is a warning

- **WHEN** the cited PDF exists and no text file is beside it
- **THEN** validation reports a warning that the citation could not be checked, and the entry is not refused for it

#### Scenario: Citation outside the repo

- **WHEN** `source.file` resolves outside the repo root
- **THEN** validation reports a finding naming `Y1` and the path

### Requirement: Pinout agrees with symbol and footprint

For an entry with a `pinout`, the recorded pad numbers SHALL equal the footprint's pad numbers, and every pad not recorded `nc` SHALL have a symbol pin. Where the symbol states a pin's role (a ground name such as `G`, `GND` or `VSS`, a power pin type, a no-connect type, or another non-numeric name for `signal`), it SHALL match the recorded role. Each finding SHALL name the refdes and pads, and up to three symbols in the same library that fit the record.

#### Scenario: Two-pin crystal symbol on a four-pad crystal

- **WHEN** `Y1` uses `Device:Crystal` and the 3225 four-pad footprint, with a pinout recording pads `1` and `3` as `signal` and pads `2` and `4` as `gnd`
- **THEN** validation reports a finding naming `Y1` and pads `2` and `4` as having no symbol pin, and names `Device:Crystal_GND24` as a symbol that fits

#### Scenario: Ground on the wrong pad

- **WHEN** `Y1` uses `Device:Crystal_GND23` (ground on pins 2 and 3) with the same pinout
- **THEN** validation reports a finding naming `Y1`, pad `3` recorded `signal` on a ground pin and pad `4` recorded `gnd` on a signal pin, and names `Device:Crystal_GND24`

#### Scenario: Matching record passes

- **WHEN** `Y1` uses `Device:Crystal_GND24` with the same pinout and a citation that checks
- **THEN** the entry has no pinout finding

#### Scenario: Pad count differs from the footprint

- **WHEN** the pinout records pads `1` to `4` and the footprint has pads `1` and `2` only
- **THEN** validation reports a finding naming `Y1`, the recorded pads and the footprint's pads

#### Scenario: Numbered pins carry no role

- **WHEN** a symbol names its pins only by number and the pinout records any roles for those pads
- **THEN** validation reports no role finding for them, and the pad-set rules still apply

#### Scenario: Derived passive that does not fit

- **WHEN** a crystal entry gives `package` `3225` and a pinout recording ground on pads `2` and `3`
- **THEN** validation reports a finding naming `Y1`, says to give `libId` and `footprint` explicitly, and names `Device:Crystal_GND23`

### Requirement: Stage-3 prompt asks for the pinout record

The stage-3 prompt SHALL ask the model to record a `pinout`, with its citation, for any part whose datasheet text is in the repo, naming parts with ground or no-connect pads (crystals first) as the priority. The `draft_bom` tool description SHALL document the record's shape and the checks above. The prompt SHALL NOT make the record a condition of completion.

#### Scenario: Prompt names the record

- **WHEN** the stage-3 prompt is rendered
- **THEN** it mentions `pinout` and its citation, and states that the record is checked against the symbol and footprint
