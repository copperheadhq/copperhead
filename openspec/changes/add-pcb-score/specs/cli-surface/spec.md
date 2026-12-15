# cli-surface — Delta Spec

## ADDED Requirements

### Requirement: `score pcb` subcommand
The CLI SHALL provide `copperhead score pcb [--file <board.kicad_pcb>] [--json]` under the `score` command group. Without `--file`, it SHALL score the configured board from `.copperhead/config.json` (joining schematic/BOM/constraint context when available); with `--file`, it SHALL score the specified `.kicad_pcb` standalone with no repository required. The command SHALL exit `0` regardless of the composite score, SHALL fail non-zero only on missing files/config or unreadable boards, and SHALL make zero LLM, network, or `kicad-cli` calls.

#### Scenario: Repo-less scoring with `--file --json`
- **WHEN** `copperhead --json score pcb --file path/to/board.kicad_pcb` runs outside any initialized Copperhead repo
- **THEN** stdout parses as JSON containing `composite`, `metrics`, `findings`, `skipped`, and `cap`, and the process exits `0`

#### Scenario: Missing board configuration exits non-zero
- **WHEN** `copperhead score pcb` runs without `--file` in a repo whose `.copperhead/config.json` has no board configured
- **THEN** stderr prints an actionable error naming the missing board configuration and the process exits `1`

## MODIFIED Requirements

### Requirement: `check --json` advisory telemetry
`copperhead check --json` SHALL include an advisory `pcbScore` field summarizing the PCB score breakdown and finding counts when a board is configured (`null` when no board is configured), and SHALL never alter the `check` exit code or `ok` boolean based on `pcbScore` findings or composite.
