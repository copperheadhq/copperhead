# create-pipeline: Delta Spec

## ADDED Requirements

### Requirement: Stage 3 uses part search when it is available

When `search_parts` is in stage 3's tool list, the stage-3 prompt SHALL ask the agent to search before choosing each active part, to prefer in-stock JLCPCB basic parts and then extended parts when assembling at JLCPCB, to record the chosen LCSC number in the component's `suppliers`, and to cite the datasheet for each spec that drove the choice in `docs/parts.citations.json`. When `search_parts` is absent, the stage-3 prompt SHALL be unchanged. Research SHALL NOT change `draft_bom` or the stage-3 completion gate.

#### Scenario: Research enabled

- **WHEN** `create` reaches stage 3 with `search_parts` available
- **THEN** the stage-3 prompt contains the search, LCSC and citation instructions, and stage 3 completes on the same `draft_bom` gate as without research

#### Scenario: Research disabled

- **WHEN** `create` reaches stage 3 with research disabled
- **THEN** the stage-3 prompt is byte-identical to the prompt without this change
