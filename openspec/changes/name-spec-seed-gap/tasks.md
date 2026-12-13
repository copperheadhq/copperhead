# Tasks

## 1. Gate

- [x] 1.1 `specSeedGap` in `src/commands/create.ts`: no SPEC.md, no heading naming Budgets, or an empty Budgets section, each with what to write; spec-seed's `isComplete` uses it
- [x] 1.2 `contractGapDetail` returns it for spec-seed, and spec-seed passes it to `finish` as its `stageGate`
- [x] 1.3 The stage prompt asks for every budget under a "## Budgets" heading

## 2. Verification

- [x] 2.1 Unit tests (`test/stage-completion.test.ts`): each gap message, the #622 SPEC, a filled section, the prompt; the existing spec-seed cases unchanged
- [x] 2.2 Pipeline test (`test/create-resilience.test.ts`): spec-seed's run gets a `stageGate` that names the missing heading and clears once it is written, and a retry's diagnosis gets the same gap. The new tests fail on `main`
- [x] 2.3 Live: a fresh `create` run of the USB-C breakout brief on `codex:gpt-5.6-luna` through all 8 stages: spec-seed completed on its first attempt, and the run ended all checks green (stage 7 resumed after a Codex 429)

## 3. Spec

- [x] 3.1 SPEC.md AC-15.47
