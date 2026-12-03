# kicad-tooling — Delta Spec

## ADDED Requirements

### Requirement: kicad-cli wrapper
The system SHALL wrap `kicad-cli` as a subprocess for ERC (`sch erc`), DRC (`pcb drc`), and SVG export, using `--format json --exit-code-violations` for checks, and SHALL detect the installed kicad-cli version at startup and fail with a clear message if absent or unsupported.

#### Scenario: ERC on a clean schematic
- **WHEN** `run_erc` executes against the fixture schematic
- **THEN** it returns `{ violations: [] }` and the underlying process exit code is 0

#### Scenario: kicad-cli missing
- **WHEN** kicad-cli is not on PATH
- **THEN** the command exits non-zero with a message naming the missing dependency, without a stack trace

### Requirement: KiCad subprocess deadlines

Each KiCad CLI invocation SHALL have a finite deadline. The timeout SHALL terminate the process tree and report the command and time limit. The default limits SHALL be 30 seconds for version and help, 300 seconds for refill DRC, 600 seconds for STEP exports, and 180 seconds for other work, with a millisecond override through `COPPERHEAD_KICAD_TIMEOUT_MS`.

#### Scenario: A KiCad check stalls

- **WHEN** an ERC or DRC process exceeds its deadline
- **THEN** the agent check fails through the normal verification gate
- **AND** running that check through `copperhead check` exits nonzero with the command and limit

### Requirement: Structured violation reports
ERC and DRC JSON reports SHALL be normalized into a single structured shape including severity, type, description, and sheet/position where available.

#### Scenario: Violation carries location
- **WHEN** the fixture schematic contains an unconnected pin and `run_erc` executes
- **THEN** the returned violation includes its type, description, and sheet/location fields

### Requirement: Read-only s-expression parsing
The system SHALL parse `.kicad_sch` files read-only to provide `list_symbols` (ref, value, footprint, sheet) and `list_nets` (net names); it SHALL NOT serialize or regenerate KiCad files.

#### Scenario: Symbols match the schematic
- **WHEN** `list_symbols` runs on the fixture schematic
- **THEN** it returns one entry per schematic symbol with real refdes, value, and footprint matching the file content

#### Scenario: Hierarchical sheets
- **WHEN** the schematic has multiple sheets
- **THEN** `list_symbols` includes symbols from every sheet with their sheet attribution

### Requirement: SVG export
The system SHALL export schematic and board SVGs via kicad-cli for rendering and before/after diffing.

#### Scenario: Export produces a file
- **WHEN** `export_svg` runs for the schematic
- **THEN** an SVG file exists at the returned path
