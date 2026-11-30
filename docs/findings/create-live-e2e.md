# Create pipeline live findings

The diagnostic runs use the repository’s USB-C power breakout brief. The acceptance run uses the repository’s medium ESP32 soil sensor brief. Both use Windows, Node 24.21.0, KiCad 10.0.8, OpenSpec 2.2.0, and the saved-login Codex provider. The upstream baseline is `fb711b5`.

| Priority and severity | Where | Symptom | Suggested | Status |
| --- | --- | --- | --- | --- |
| P0 BLOCKER | `src/openspec/cli.ts`, `openspecInit` | OpenSpec 2.2.0 rejects `init --no-interactive` with `unknown option` and exits 1 on a clean workspace. | Use `init --tools none` to initialize the workspace without installing agent integrations. | Reproduced against the nominal invocation. The patched wrapper created a workspace and recognized it on the second call. This also occurs in [PR #454](https://github.com/copperheadhq/copperhead/pull/454). |
| P0 BLOCKER | `src/capabilities/handlers.ts`, `propose_change` and `validate_change` | The first provider-backed run stopped in `spec-seed` after `validate_change` rejected a proposal with no capability delta. The proposal tool wrote only `proposal.md` and `tasks.md`, and editing tools were still locked. | Accept capability deltas as part of `propose_change` and let OpenSpec validate them before unlocking edits. | The gated OpenSpec regression verifies both rejection without a delta and successful validation with one. The next live attempt wrote and validated four deltas. Also reported in [PR #454](https://github.com/copperheadhq/copperhead/pull/454). |
| P1 DEFECT | `src/commands/create.ts`, stage-one prompt and completion predicate | The first run that validated and committed the requirements still stopped in `spec-seed`. Commit `3199ed8` in the run sandbox records the numerical budgets under topic headings. The predicate requires a nonempty Budgets section, and the recovery log reported only a generic artifact failure. | State the expected heading in the prompt and report it in the recovery message. | A focused test verifies the diagnostic for a spec without a Budgets section. With the updated prompt, the real provider added the required section in commit `5edc3d9`. The pipeline reported `1/8 stages` and entered `architecture`. |

## Verification to date

- The first real provider run exited 1 in `spec-seed` at the missing OpenSpec capability delta.
- The second real run exited 1 after producing a `spec-seed` commit whose requirements document lacked the required heading.
- Build, typecheck, and Markdown lint passed for tracked source and documentation. The lint invocation excluded generated manual-test sandboxes.
- The focused KiCad and OpenSpec run passed 48 tests and skipped the gated live test. The separately run stage-one and OpenSpec regression selection passed 10 tests.
- The full Windows run with the isolated KiCad config had 1,407 passed, 27 failed, and 22 skipped. Running the eleven affected files against unchanged `fb711b5` on the same host produced the same 27 failing test titles. The upstream CI run for that commit passed. [Baseline CI](https://github.com/copperheadhq/copperhead/actions/runs/45969802897)
- The medium-board acceptance run reached `part-selection` after committing `spec-seed` as `3df4671` and `architecture` as `9e37a24` in its run sandbox.
