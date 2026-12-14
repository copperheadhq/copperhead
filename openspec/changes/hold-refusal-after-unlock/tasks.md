# Tasks

## 1. Loop and prompt

- [x] 1.1 `runAgentLoop` holds back a `finish` with `outcome: "refuse"` when tools absent from the reply's list are available by the time it runs, naming them, recording `tool-not-run` (AC-3.27)
- [x] 1.2 The base workflow prompt names every gated tool as absent until validation passes, and says not to refuse for want of a tool before then

## 2. Verification

- [x] 2.1 Tests (`test/observability.test.ts`, `#606` block): the live reply (propose, validate, refuse) is held back and the next reply's refusal ends the run, which fails on `main`; a reply that unlocked nothing refuses at once; a `done` after a same-reply unlock is dispatched
- [x] 2.2 Live: the #594 sandbox's stage 6 on `codex:gpt-5.6-luna`, with #605: stages 6 to 8 complete, all checks green

## 3. Spec

- [x] 3.1 SPEC.md AC-3.27, and the §4 loop description
