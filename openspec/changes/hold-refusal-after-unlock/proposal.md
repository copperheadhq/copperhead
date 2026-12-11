# hold-refusal-after-unlock: Proposal

## Why

`create` stopped at stage 6 (outputs) on a refusal the model wrote against a tool list that was already out of date (#606). In one reply it called `propose_change` and `validate_change`, then `finish` with `outcome: "refuse"` because "the catalog has no Gerber/drill, DXF, STEP, or BOM.csv export tools". `export_outputs` is a gated tool, so it was absent when the reply began. The `validate_change` in that same reply unlocked it. The loop accepted the refusal anyway, and the recovery supervisor stopped the run for a human, judging the tools "genuinely unavailable". The base prompt names only `edit_file` and `write_file` as unlocking after validation, though 11 tools do.

## What Changes

- **A refusal after a same-reply unlock is answered, not run.** A `finish` with `outcome: "refuse"` that comes after a `validate_change` in the same reply has unlocked tools gets the tool result `not run: this refusal was written before validate_change in this reply unlocked …`, naming the tools that appeared. The transcript records a `tool-not-run` event, and the run goes on, so the model refuses again in a later reply if it still must. A `finish` with `done` is unchanged, since its own gates check the work.
- **The base workflow prompt names every gated tool** as absent until validation passes and appearing in the next reply, and tells the model never to refuse for want of a tool before `validate_change` has passed.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `agent-core`: the loop's handling of a `finish` in a reply (beside AC-3.23, #296) gains AC-3.27.

## Impact

- `src/agent/loop.ts`: the per-call dispatch holds back such a refusal, comparing the tools available now with those the reply began with.
- `src/agent/prompts.ts`: the workflow step on `validate_change`.
- `openspec/specs/SPEC.md`: AC-3.27, and the loop description in §4.
- Tests: `test/observability.test.ts`, a new `#606` block.
