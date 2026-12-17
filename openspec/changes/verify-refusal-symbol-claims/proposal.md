# Proposal: verify-refusal-symbol-claims

## Why

Issue #197: during schematic capture (stage 4), a run probed truncated `lib_id`s (`Audio:TLV320`, `Isolator:TLP`), ignored the validator's real in-library candidates (`TLV320AIC23BPW`, `TLP127`, ...), recorded a fabricated constraint claiming the `Audio` and `Isolator` libraries and symbols were absent, and refused. The recovery supervisor accepted that environmental claim at face value and aborted with two attempts remaining on a machine that had the full stock KiCad symbol library set installed.

Injecting advisory symbol facts into the supervisor prompt is not enough: a supervisor model can still return `abort`, a timed-out diagnosis fails safe to `abort`, and a refusal carrying a registered `constraint-conflict` blocker bypasses diagnosis altogether. Symbol availability is a deterministic machine fact; no stage stop or abort that turns on missing symbols or libraries should be accepted when the host's libraries disprove the claim.

## What Changes

- **Deterministic symbol-claim verification.** Before `create` classifies a refused attempt (or accepts a recovery supervisor `abort`), it runs an LLM-free re-probe of absence claims in the refusal summary, structured `blockers`, `record_constraint` calls from that attempt, or the supervisor's abort reason against the host's installed KiCad symbol libraries (through an injectable lookup seam for offline testing).
- **Demotion of contradicted `constraint-conflict` blockers.** Any verified blocker whose symbol or library absence premise is disproved by the host's libraries is dropped before classification, while genuine electrical or budget blockers on the same refusal still stop for a human decision.
- **`unverified-refusal` classification and abort override.** A refusal without surviving verified blockers whose symbol or library absence claim is disproved classifies as `unverified-refusal`. While `maxStageRetries` remain, a supervisor `abort` is overridden to a retry at the same turn budget, and the machine-verified contradiction (naming the resolving `lib_id`s, installed candidates, and any contradicted constraint keys) is prepended to recovery guidance. Genuine environmental gaps and non-symbol failures continue to honor supervisor `abort`.

Out of scope: write-time blocking inside `record_constraint` during general `do` or `sync` runs, and invoking `kicad-cli` subprocesses to expand project `sym-lib-table` variables during recovery diagnosis.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `create-pipeline`: stage attempt classification gains `unverified-refusal`, demotes contradicted symbol-availability `constraint-conflict` blockers, and overrides supervisor `abort` verdicts whose symbol-availability premise is disproved by the host's installed symbol libraries.

## Impact

- `src/kicad/symlib.ts` (`listLibrarySymbols` over mtime-cached library names), `src/agent/recovery.ts` (`SymbolLookup`, `verifySymbolAvailabilityClaims`, `transcriptRecordedConstraints`, `formatSymbolContradictions`).
- `src/commands/stage-recovery.ts` (`AttemptCause` union, `classifyAttempt` precedence, `verifyRefusalSymbolClaims`), `src/commands/create.ts` (pre-classification refusal verification, supervisor abort verification, contradiction guidance injection).
- `openspec/specs/SPEC.md` sections 2.5 and 4.5, AC-18.8 narrowed, AC-18.17 through AC-18.21 added.
- `test/recovery.test.ts` and `test/stage-recovery.test.ts` offline unit and pipeline tests.
