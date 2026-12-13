# name-spec-seed-gap: Design

## Context

Each create stage has an `isComplete` check, run after the stage's agent run. When it fails, `contractGapDetail` gives the reason to the retry diagnosis, and from there to the next attempt's prompt. Layout-draft (#310) and part-selection also pass their gap to the run as a `stageGate`, so `finish` refuses with it and the agent fixes it before the attempt ends. Spec-seed had neither: its check returned only a boolean, and a failure was "no usable artifact was produced".

## Goals / Non-Goals

**Goals:**
- A spec-seed attempt that misses the heading is told so, in-run, and fixes it in the same attempt.
- The prompt asks for what the check requires.

**Non-Goals:**
- Changing what completes spec-seed. The rule (a heading naming Budgets, with non-comment content, subsections counted) stays, so the init scaffold's placeholder still fails and every existing spec still passes.

## Decisions

- **One function for the check and its message.** `specSeedGap` holds the rule, and `isComplete` is `specSeedGap(...) === null`, so the message cannot drift from the check.
- **A `stageGate` for spec-seed.** The comment beside the gates said other stages had none because "their gaps have no specific message yet, and a generic one would only spend turns". Spec-seed now has one. Without the gate, the attempt commits, fails the post-run check, and spends a diagnosis and a whole new attempt.
- **Name the heading in the prompt.** "Budgets" was a requirement of the check only. The prompt now says to put every budget, with its value, under "## Budgets", and that subsections are fine.

## Risks / Trade-offs

- `finish` now refuses a spec-seed run without the heading, which costs a turn. That replaces a failed attempt, a diagnosis call and a re-run.
