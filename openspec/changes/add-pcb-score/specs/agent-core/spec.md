# agent-core — Delta Spec

## ADDED Requirements

### Requirement: Read-only `score_pcb` capability tool
The tool catalog (`src/capabilities/index.ts`) SHALL expose a `score_pcb` diagnostic tool that runs the PCB analyzer and scorer against the repository's configured `.kicad_pcb` and returns the composite score, per-metric summary, and top findings without modifying any file. `score_pcb` SHALL remain available before a change proposal is validated (`gate: () => true`).

#### Scenario: `score_pcb` runs without unlocking edits
- **WHEN** an agent calls `score_pcb` before `validate_change` has unlocked `edit_file` or `write_file`
- **THEN** `score_pcb` executes cleanly, returns structured PCB findings and composite score, and leaves edit tools locked

#### Scenario: Stage 5 `layout-draft` guidance references `score_pcb`
- **WHEN** `create` runs Stage 5 (`layout-draft`) on a populated board
- **THEN** the stage prompt directs the agent to consult `score_pcb` and cite measured placement/routing observations in `LAYOUT.md` under `## Draft quality`
