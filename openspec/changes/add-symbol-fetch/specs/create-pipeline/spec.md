# create-pipeline — Delta Spec

## ADDED Requirements

### Requirement: A required part with no installed symbol stops for a fetch

Stage 3 (part selection) SHALL direct the agent, when a required MPN has no installed symbol, to call `finish` with `outcome: "refuse"` and one `missing-symbol` blocker per part (`{kind, mpn, lcsc}`), rather than substitute the part or drop it to a connector. A `missing-symbol` stop SHALL spend no retry and no diagnosis turn, exactly as a verified constraint conflict does: the stage stops for a human decision, and the printed block names the MPN and the exact `copperhead symbols fetch` command.

This preserves design D1 (a required MPN is never silently substituted) while making the gap actionable: the run cannot draw the schematic without the symbol, so stopping early with the command is the only useful outcome. Stage 3's completion contract is unchanged.

#### Scenario: Required part has no symbol

- **WHEN** stage 3 considers a required MPN and no installed symbol matches it
- **THEN** the agent refuses with a `missing-symbol` blocker, the stage stops, and the block names `copperhead symbols fetch <LCSC-id>`

#### Scenario: Stop is not retried

- **WHEN** a stage ends refused with a `missing-symbol` blocker
- **THEN** no second attempt and no supervisor diagnosis run, and the decision block is written

## MODIFIED Requirements

### Requirement: `verify_symbols` and `symbols fetch` share the project symbol anchor

`verify_symbols` SHALL search the same project-local `easyeda-symbols` folder that `symbols fetch` wrote to and that `search_symbols`/`symbol_pins` read, using the project root and config rather than the schematic file's own directory. In a project whose board and schematic sit in different folders, a library fetched for the board's folder SHALL be found by `verify_symbols`, and the check SHALL not report it as not installed.

#### Scenario: Split-folder project

- **WHEN** `symbols fetch` imports a symbol for a project whose board is in `pcb/` and schematic in `sch/`, and `verify_symbols` checks `sch/main.kicad_sch`
- **THEN** the fetched library is checked against the schematic, with zero symbols skipped as uninstalled

### Requirement: `symbols fetch` verifies the expected part and reports the import

`symbols fetch` SHALL accept an optional expected MPN. The imported symbol's name and `MPN` property SHALL be compared to the expected MPN with case, surrounding whitespace and interior spaces normalized; a mismatch SHALL fail naming the imported name, its MPN, the LCSC id and the expected MPN, and SHALL NOT write the library or the `sym-lib-table`. When no expected MPN is given, the result SHALL report the symbol name, MPN and LCSC property, and the global `--json` flag SHALL return them as JSON together with the datasheet review instruction.

#### Scenario: Typo imports a different part

- **WHEN** the expected MPN is `TLV3691IDCKR` and the LCSC id resolves to `TLV3692IDCKR`
- **THEN** `symbols fetch --mpn TLV3691IDCKR` fails naming both parts, and the project is unchanged

#### Scenario: JSON output

- **WHEN** `symbols fetch C180352` runs with `--json`
- **THEN** the output is a JSON object containing `libId`, `name`, `mpn`, `lcsc` and the review instruction
