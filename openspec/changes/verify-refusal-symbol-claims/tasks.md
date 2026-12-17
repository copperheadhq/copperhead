## 1. Symbol-claim verifier

- [x] 1.1 Export `listLibrarySymbols` in `src/kicad/symlib.ts` using the mtime-cached symbol-name reader, matching library nicknames exact-first then case-insensitively and excluding sub-unit children.
- [x] 1.2 Add injectable `SymbolLookup`, `createFsSymbolLookup`, `verifySymbolAvailabilityClaims`, `transcriptRecordedConstraints`, and `formatSymbolContradictions` in `src/agent/recovery.ts`.
- [x] 1.3 Add offline unit tests in `test/recovery.test.ts` covering resolving `lib_id`s, truncated `lib_id` candidates, cross-library matches, library-only absence claims, bare symbol absence claims, genuine environmental gaps, non-symbol refusals, contrastive clauses, case/format variations, bullet lists, and injected in-memory lookups.

## 2. Stage recovery and pipeline enforcement

- [x] 2.1 Add `'unverified-refusal'` to `AttemptCause`, extend `classifyAttempt` with `contradictedSymbolClaims`, and add `verifyRefusalSymbolClaims` in `src/commands/stage-recovery.ts`.
- [x] 2.2 Wire pre-classification refusal verification, contradicted blocker demotion, supervisor abort verification, and contradiction guidance injection into `src/commands/create.ts` (with optional `symbolDirs` and `symbolLookup` on `CreateOptions`).
- [x] 2.3 Add offline unit and pipeline tests in `test/stage-recovery.test.ts` covering AC-18.17 through AC-18.21.

## 3. Specification and verification

- [x] 3.1 Update `openspec/specs/SPEC.md` (sections 2.5, 4.5, AC-18.8, and AC-18.17 through AC-18.21) and `openspec/changes/verify-refusal-symbol-claims/specs/create-pipeline/spec.md`.
- [x] 3.2 Verify `npm run lint:md`, `npm run typecheck`, `npm run build`, and `npm test`.
