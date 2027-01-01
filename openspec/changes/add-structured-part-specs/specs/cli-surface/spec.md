# cli-surface — Delta Spec

## ADDED Requirements

### Requirement: `export bom --allow-incomplete`

`export bom` SHALL accept `--allow-incomplete`, which exports a version 2 manifest with missing required fields and warns for each, and SHALL NOT skip part-data errors.

#### Scenario: Flag accepted

- **WHEN** `copperhead export bom --supplier mouser --allow-incomplete` runs on a complete manifest
- **THEN** it exits 0 and prints no `INCOMPLETE` warning

### Requirement: `parts` command group

The CLI SHALL provide `parts import [--dry-run] [--force]`, `parts check`, `parts render` and `parts schema` (prints the generated JSON Schema), each LLM-free and network-free and honouring the global `--json`. Each SHALL exit non-zero with a message and no stack trace when it refuses.

#### Scenario: Check exit codes

- **WHEN** `copperhead parts check` runs on a complete version 2 manifest, then on one with a gap
- **THEN** the first exits 0 and the second exits 1 listing the gap

#### Scenario: Warnings do not fail check

- **WHEN** `copperhead parts check` runs on a complete manifest whose only finding is a lookalike-MPN warning
- **THEN** it exits 0 and prints the warning
