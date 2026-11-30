# cli-surface — Delta Spec

## ADDED Requirements

### Requirement: PCB verification and scoring share the zone filler

KiCad-enabled verification and candidate scoring SHALL use the shared scratch refill with the board's project and custom rule files. The check SHALL stop when a required refill is unavailable or fails. Verification SHALL leave the input board unchanged.

#### Scenario: Refill uses project rules (AC-23.6)

- **WHEN** the input board has pours and project or custom rules
- **THEN** the shared refill uses those rules and the check sees its refreshed fills
- **AND** the original board's bytes stay unchanged


### Requirement: `pcb reuse` points at its records
`copperhead pcb reuse` SHALL print where placement.md is, and how many parts
the selected option, or the applied one, changes. With `--json` it SHALL
include placement.md's path and each option's count of changed parts.

#### Scenario: A run says what it would change
- **WHEN** `copperhead pcb reuse --reference ref.kicad_pcb` ends without
  `--apply`
- **THEN** it prints the path of placement.md and "selected option <id>
  changes <n> part(s); --apply writes it"
