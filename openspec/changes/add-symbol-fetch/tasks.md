# add-symbol-fetch: Tasks

## 1. `missing-symbol` refusal kind

- [x] 1.1 Widen `RefusalBlocker` to `ConstraintConflictBlocker | MissingSymbolBlocker` (`{kind, mpn, lcsc}`) in `src/agent/context.ts`
- [x] 1.2 Parse and validate the new kind in `parseBlockers`, rejecting a malformed LCSC id by field
- [x] 1.3 Verify a missing symbol without a registry key in the `finish` handler; keep constraint conflicts registry-checked
- [x] 1.4 Summarise it in the loop with the exact `copperhead symbols fetch <LCSC-id>` command
- [x] 1.5 Classify it as `missing-symbol` and render it in `renderDecisionStop` with the fetch command and one route
- [x] 1.6 Stop the stage on it in `create`, like a verified conflict, with no retry and no diagnosis

## 2. Stage 3 refuses a required missing part

- [x] 2.1 Rewrite the stage-3 preserve-MPN sentence to call `finish` with `outcome "refuse"` and a `missing-symbol` blocker per part
- [x] 2.2 Leave stage 3's completion gate unchanged, and record why in the delta spec

## 3. One shared project symbol folder

- [x] 3.1 Anchor `projectSymbolDirs` on the schematic's folder (falling back to the board), where `.kicad_pro`, `sym-lib-table` and drafting live
- [x] 3.2 Import (`symbols fetch`), `search_symbols`, `symbol_pins`, drafting and `verify_symbols` all use that anchor
- [x] 3.3 Give `verifySchematicSymbols` an optional `{root, config}` anchor and pass it from the `verify_symbols` handler
- [x] 3.4 Test a split-folder project: drafting resolves the imported symbol, verification checks it with a pin-mismatch finding
- [x] 3.5 Serialize the `sym-lib-table` read-modify-write under a lock and re-check duplicates under it; test two concurrent imports keep both rows

## 4. `symbols fetch` MPN verification and JSON

- [x] 4.1 Export `property` from `src/kicad/sexp.ts` and read the symbol's `MPN` and `LCSC Part` properties
- [x] 4.2 Accept an expected MPN, compare it normalized against the symbol name and `MPN` property, and fail naming both on mismatch
- [x] 4.3 Return `{libId, name, mpn, lcsc}` and print the MPN/LCSC when present
- [x] 4.4 Add `--mpn` and honour the global `--json` with the result and the review instruction
- [x] 4.5 Tests: matching and mismatched MPN, no table rewrite on mismatch, reported properties
