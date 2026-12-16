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

### Requirement: `check --json` includes advisory `pcbScore`
`copperhead check --json` SHALL include an advisory `pcbScore` field summarizing the PCB score composite, metric breakdown, findings, and skipped families when a board is configured (`null` when no board is configured), and SHALL never alter the `check` exit code or `ok` boolean based on `pcbScore` findings or composite.

#### Scenario: check --json exposes pcbScore without gating
- **WHEN** `copperhead check --json` runs on a repo whose configured board passes DRC cleanly while `pcbScore` reports findings
- **THEN** the JSON output contains `pcbScore` with composite, breakdown, and findings, `ok` remains `true`, and the process exits `0`

#### Scenario: check --json with no configured board emits null pcbScore
- **WHEN** `copperhead check --json` runs on a schematic-only repo with no board configured
- **THEN** the JSON output includes `pcbScore: null` and exits without erroring on the missing board
