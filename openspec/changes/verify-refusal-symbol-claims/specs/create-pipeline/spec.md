# create-pipeline delta spec

## MODIFIED Requirements

### Requirement: Stage attempt cause classification

After every stage attempt that does not complete the stage, `create` SHALL deterministically verify any symbol or library absence claims on a refused attempt against the host's installed KiCad symbol libraries and SHALL classify the cause before deciding what to do next: `constraint-conflict` when the attempt refused with at least one verified constraint-conflict blocker whose premise was not contradicted by installed symbol libraries; `unverified-refusal` when the attempt refused and at least one cited-absent `lib_id` or library is contradicted by the host's installed symbol libraries; `turn-budget-exhausted` when the run ended on the turn budget, or when it refused with no verified blocker and no symbol-claim contradiction after using at least 80% of its budget (the budget the run ended with, rounded up); otherwise `other`. The classification and the action taken SHALL be logged as a stage line and recorded in the attempt's run summary; when a refusal is classified as `turn-budget-exhausted`, both SHALL say so with the turns used and the budget.

#### Scenario: Cause is logged for every attempt (AC-18.6)

- **WHEN** part selection's second attempt ends on the turn budget
- **THEN** the create log holds a stage line for the attempt's start (`running (attempt 2/3)`), one naming the cause `turn-budget-exhausted`, and one naming the action taken, in that order

#### Scenario: A refusal near the end of the budget escalates (AC-18.16)

- **WHEN** part selection's first attempt refuses with no verified blocker and no contradicted symbol-availability claim at turn 37 of 40, and the supervisor says retry
- **THEN** the cause line reads `turn-budget-exhausted (refused at turn 37 of 40)`, the second attempt runs with 60 turns, and the attempt's `summary.md` records the same cause

#### Scenario: A refusal with turns to spare and no symbol contradiction stays other (AC-18.8)

- **WHEN** an attempt refuses at turn 3 of 40 citing a constraint that is not registered and making no contradicted symbol-availability claim
- **THEN** the cause is `other`, the recovery supervisor is consulted as before, its verdict decides the retry, and the retry keeps the budget

### Requirement: Verified constraint conflict stops the stage

Before a registered `constraint-conflict` blocker stops a stage, `create` SHALL re-probe any symbol or library absence claims in the blocker's `required` and `found` fields, its constraint registry entry, and any `record_constraint` call for that key in the attempt's transcript against the host's installed symbol libraries. A blocker whose absence premise is contradicted SHALL be demoted and SHALL NOT count as a verified blocker. When at least one verified blocker remains (`constraint-conflict`), `create` SHALL NOT call the recovery supervisor and SHALL NOT retry. It SHALL print a decision block that names, for each surviving verified blocker, the constraint key, its required value, the failing candidate, the attempt that found it and the document the constraint was recorded from; states the two ways forward (revise the constraint and the document it comes from, or name a compliant part in the brief or `docs/SUBSYSTEMS.md`); and says that re-running `create` resumes at this stage. The block SHALL be appended to the attempt's `summary.md`. The pipeline SHALL exit non-zero with the completed stages still committed.

#### Scenario: Conflict stops without retry (AC-18.7)

- **WHEN** part selection's first attempt refuses with a verified blocker on `protection.precharge_bypass` and `maxStageRetries` is 2
- **THEN** no second attempt starts, no diagnosis call is made, the terminal shows the decision block naming the key, `>= 16 A`, the failing relay and attempt 1, and `create` exits non-zero with spec-seed and architecture still committed

#### Scenario: Disproved symbol blocker is demoted while a genuine blocker still stops (AC-18.19)

- **WHEN** an attempt refuses with a registered blocker claiming an installed symbol library is missing alongside a genuine registered blocker on `protection.precharge_bypass`
- **THEN** the contradicted symbol blocker is dropped and only `protection.precharge_bypass` appears in the decision stop

## ADDED Requirements

### Requirement: Deterministic verification of symbol-availability refusals and aborts

When an attempt's cause is `unverified-refusal`, or when a recovery supervisor `abort` verdict's reason states a symbol or library absence claim contradicted by the host's installed symbol libraries, `create` SHALL NOT stop on `abort` while `maxStageRetries` remain. Instead, `create` SHALL retry and prepend the machine-verified contradiction lines and any contradicted constraint keys to the next attempt's recovery guidance. Genuine absence claims and exhausted retry budgets SHALL still stop the stage.

#### Scenario: False missing-lib_id refusal overrides supervisor abort (AC-18.17)

- **WHEN** an attempt refuses claiming `Audio:TLV320AIC23BPW` does not exist on a machine where `Audio:TLV320AIC23BPW` resolves, and the recovery supervisor returns `abort`
- **THEN** the attempt is classified as `unverified-refusal`, the abort is overridden, attempt 2 runs with the same turn budget, and its recovery guidance names `Audio:TLV320AIC23BPW`

#### Scenario: Truncated lib_ids and library-only absence claims retry with candidates (AC-18.18)

- **WHEN** an attempt records a constraint claiming the `Audio` and `Isolator` libraries are missing (or probes truncated `Audio:TLV320` and `Isolator:TLP`) and refuses on a machine where both libraries exist and yield candidates
- **THEN** the attempt is classified as `unverified-refusal`, a supervisor `abort` is overridden, and attempt 2's guidance names the available candidates (`Audio:TLV320AIC23BPW`, `Isolator:TLP127`, ...) and the contradicted constraint key

#### Scenario: Genuine environmental gap and non-symbol aborts still stop (AC-18.20)

- **WHEN** an attempt refuses citing a `lib_id` and library that genuinely do not exist on the host (or fails on a non-symbol error) and the supervisor returns `abort`
- **THEN** the cause is `other` and `create` stops on the supervisor's recommendation

#### Scenario: Retry budget still bounds contradicted refusals (AC-18.21)

- **WHEN** `maxStageRetries` is 1 and both attempt 1 and attempt 2 refuse with a contradicted symbol-availability claim
- **THEN** attempt 1 retries with the contradiction guidance and attempt 2 stops on exhausted auto-retries
