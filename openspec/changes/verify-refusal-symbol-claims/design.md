# Design: verify-refusal-symbol-claims

## Context

`symbolAvailabilityFacts` (`src/agent/recovery.ts`) already re-probes `Lib:Name` tokens from failure text and transcript excerpts to supply an advisory fact block to `diagnoseStageFailure`. Three paths still allow a false symbol-availability claim to stop a stage prematurely (#197):

1. `diagnoseStageFailure` leaves the final `retry` vs `abort` verdict to a model call (and fails safe to `abort` on timeout or parse error).
2. `symbolAvailabilityFacts` scans only `Lib:Name` tokens, missing library-only absence claims such as "the Audio and Isolator libraries are entirely missing".
3. Under AC-18 (`harden-stage-recovery`), a refusal carrying a registered `constraint-conflict` blocker classifies as `constraint-conflict` and stops before `diagnose()` runs, even when the constraint itself was recorded during the attempt to assert a false symbol or library gap.

## Goals / Non-Goals

**Goals:**

- Deterministically reject false symbol or library absence premises on stage refusals, `constraint-conflict` blockers, and supervisor `abort` reasons without an LLM call.
- Inject concrete, machine-verified `lib_id`s and library candidates into retry guidance while keeping `classifyAttempt` pure and `maxStageRetries` strictly bounded.
- Keep verification hermetic and offline-testable via an injectable `SymbolLookup` interface and `symbolDirs` option.

**Non-Goals:**

- Never scan machine tool-result lines in the transcript excerpt for contradictions, so an unrelated `Device:R` mention in earlier tool output cannot veto a genuine DRC or provider abort.
- Never alter genuine electrical or budget `constraint-conflict` stops (AC-18.7) or genuine environmental symbol gaps where cited symbols and libraries truly do not exist.

## Decisions

### D1: Probe absence clauses from claims only, never raw tool outputs

`verifySymbolAvailabilityClaims` splits claim text into clauses (breaking on newlines, sentence punctuation followed by whitespace, and contrastive conjunctions `but`, `while`, `whereas`, `although`, `though`, while propagating absence headers ending in `:` onto immediately following list items) and probes identifiers only inside clauses matching explicit absence cues. Containment phrases that affirm a library exists ("TLV320AIC3204 does not exist in the Audio library", "the Audio library lacks TLV320AIC3204") probe only the symbol, never accusing the caller of claiming the `Audio` library itself is uninstalled.

### D2: Pure classification over pre-verified blockers and contradiction counts

`verifyRefusalSymbolClaims` runs before `classifyAttempt` on `outcome === 'refused'`, checking each blocker (its `required`, `found`, registry entry, and in-run `record_constraint` text), any `record_constraint` calls recorded in the attempt's transcript, and `res.summary`. Blockers whose absence premise is contradicted are dropped from `verifiedBlockers`. `classifyAttempt` remains synchronous and pure, reading `blockers` and `contradictedSymbolClaims` in precedence order: `constraint-conflict`, `unverified-refusal`, `turn-budget-exhausted`, `other`.

### D3: Supervisor abort override with bounded retries

The `attempt > config.maxStageRetries` check runs before diagnosis, so `unverified-refusal` cannot extend a stage past its retry budget. When retries remain, `diagnose()` still runs for cost accounting and extra guidance, and if `diagnosis.verdict === 'abort'`, `create` also checks `diagnosis.reason` with `verifySymbolAvailabilityClaims`. Whenever contradictions exist (from the refusal or from the supervisor's own abort reason), the `abort` verdict is overridden to a retry and `formatSymbolContradictions` is prepended to `guidance`, naming any contradicted constraint keys so a restored docs-only draft removes them.

## Risks / Trade-offs

- [Partial false claim in one clause ("Optoisolator:TLP9999QQ and Audio:TLV320AIC23BPW are missing")] -> Treated as contradicted because part of the refusal's absence premise is false; costs at most one bounded retry with exact availability facts injected.
- [No readable symbol libraries on host (`installedLibraries` empty)] -> Returns zero contradictions so unconfigured environments keep existing behavior rather than guessing.

## Migration Plan

None. Existing configuration and run artifacts remain compatible.
