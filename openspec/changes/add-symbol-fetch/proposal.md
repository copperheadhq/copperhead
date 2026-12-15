# add-symbol-fetch: Proposal

## Why

A required MPN can have no installed symbol. The schematic stage draws only from installed symbols, so a BOM row whose symbol is absent makes the run unwinnable after the BOM is fixed. The only remedy today is a manual `copperhead symbols fetch <LCSC-id>`, but the pipeline does not tell the user which part to fetch, and an agent that hits the gap fumbles: it either draws the wrong part or refuses in prose that names nothing actionable.

Three smaller gaps surround it. Import, search, drafting and verification disagreed on where a fetched library lives (import and search used the board anchor, drafting and verification the schematic's folder), so a project whose board and schematic sit in different folders could import a symbol that search found but drafting and `verify_symbols` could not. Two concurrent imports could also read the same `sym-lib-table` and the second rename drop the first row. And `symbols fetch` accepts any LCSC id and imports whatever it resolves to, so a typo silently imports a different part; the CLI also ignored the global `--json` flag and always printed prose.

## What Changes

- **A new refusal kind, `missing-symbol`**: with `outcome: "refuse"`, a blocker may be `{kind: "missing-symbol", mpn, lcsc}`. The finish tool verifies it without a registry key (the part is required and absent by construction), carries it to the run result and the transcript event, and the summary prints the exact `copperhead symbols fetch <LCSC-id>` command. Such a stop is a human decision, like a verified constraint conflict, not a supervisor retry. A malformed `lcsc` is rejected field by field.
- **Stage 3 refuses a required part instead of substituting it**: the stage-3 prompt directs the agent to call `finish` with a `missing-symbol` blocker for each required MPN it cannot draw, so the pipeline stops and prints the fetch command. Design D1 (never substitute a required MPN) is preserved.
- **One project symbol folder for import, search, drafting and verification**: it is anchored on the schematic's folder (where `.kicad_pro`, `sym-lib-table` and drafting live), falling back to the board, so a split-folder project resolves an imported symbol in every path. Concurrent imports serialize their `sym-lib-table` read-modify-write under a lock and re-check duplicates under it, so neither row is lost.
- **`symbols fetch --mpn <mpn>` verifies the imported part**: the imported symbol's name and `MPN` property are compared to the expected MPN (trimmed, upper-cased, spaces removed), and a mismatch fails naming both instead of importing the wrong part. The result reports the symbol name, MPN and LCSC property, and `--json` returns them as JSON with the review instruction.

## Capabilities

### Modified Capabilities

- `agent-core`: the `finish` blocker union gains `missing-symbol`; blocker parsing, verification, summary and run-refused event handle it.
- `create-pipeline`: stage 3 refuses with a `missing-symbol` blocker; `verify_symbols` and `symbols fetch` share the project symbol anchor, and `symbols fetch` gains `--mpn` and JSON output.

## Impact

- **Code**: `src/agent/context.ts` (`RefusalBlocker` union), `src/capabilities/handlers.ts` (`parseBlockers`, the finish schema and verification, `verify_symbols`), `src/agent/loop.ts` (blocker summary), `src/commands/stage-recovery.ts` (`classifyAttempt`, `renderDecisionStop`), `src/commands/create.ts` (stop handling, stage-3 prompt), `src/kicad/symlib.ts` (`verifySchematicSymbols` anchor), `src/kicad/sexp.ts` (export `property`), `src/commands/symbols.ts` (MPN verification, return shape), `src/cli.ts` (`--mpn`, `--json`).
- **Tests**: `test/refusal-blockers.test.ts` (verification, malformed LCSC id), `test/stage-recovery.test.ts` (classification, render, create stop), `test/symbol-fetch.test.ts` (MPN match/mismatch, properties, split-folder anchor).
- **Unchanged contracts**: the fetch remains the only network path and no agent tool runs it; design D1 (no silent substitution of a required MPN) is unchanged.
