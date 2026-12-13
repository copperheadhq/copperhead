# name-spec-seed-gap: Proposal

## Why

`create` stopped at stage 1 (spec-seed) in the pre-release test for 0.15.1 (#622), though the model wrote a full `docs/SPEC.md` three times. The stage completes only on a heading naming Budgets with content under it, a rule that keeps the init scaffold's empty placeholder from counting. But the stage prompt asks only for "top-level constraints and budgets", and this run's spec put its budgets under "Electrical requirements" and "Cost requirement". When the check failed, the gap was the generic "no usable artifact was produced", so the retry diagnosis guessed that the edits had been skipped, and every attempt repeated the spec. Earlier runs passed only because the model happened to write a heading like "## Electrical budgets".

## What Changes

- **`specSeedGap`** returns what spec-seed lacks: no `docs/SPEC.md`, no heading naming Budgets, or a Budgets section with no content. `isComplete` uses it, with the same rule as before.
- **The gap is named:** `contractGapDetail` returns it for spec-seed, so a retry hears it, and spec-seed passes it to `finish` as its `stageGate`, so the model hears it in-run, as layout-draft (#310) and part-selection already do.
- **The stage prompt** asks for every budget under a "## Budgets" heading.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `create-pipeline`: spec-seed's completion gap is specific and checked at `finish` (AC-15.47).

## Impact

- `src/commands/create.ts`: `specSeedGap`; spec-seed's `isComplete`, prompt and `stageGate`; `contractGapDetail`.
- `openspec/specs/SPEC.md`: AC-15.47.
- Tests: `test/stage-completion.test.ts` (`specSeedGap`), `test/create-resilience.test.ts` (in-run gate and retry).
