# create-pipeline: Delta Spec

## ADDED Requirements

### Requirement: Stage 3 uses part search when it is available

When `search_parts` is in stage 3's tool list, the stage-3 prompt SHALL ask the agent to search before choosing each active part, to prefer in-stock JLCPCB basic parts and then extended parts when assembling at JLCPCB, to record the chosen LCSC number in the component's `suppliers`, and to cite the datasheet for each spec that drove the choice in `docs/parts.citations.json`, state the board's `requirements` (temperature range, rails and assembler), and state each part's operating temperature range and the rails it touches. When `search_parts` is absent, the stage-3 prompt SHALL be unchanged. With research enabled, stage 3 SHALL complete only when `draft_bom`'s build-readiness check reports no error; with research off, the stage-3 completion gate SHALL be unchanged.

#### Scenario: Research enabled

- **WHEN** `create` reaches stage 3 with `search_parts` available
- **THEN** the stage-3 prompt contains the search, LCSC, citation, requirements and temperature instructions, and stage 3 completes only when `draft_bom` reports no build-readiness error

#### Scenario: Research disabled

- **WHEN** `create` reaches stage 3 with research disabled
- **THEN** the stage-3 prompt is byte-identical to the prompt without this change
