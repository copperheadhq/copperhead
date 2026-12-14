# add-symbol-fetch: Proposal

## Why

A required MPN can have no installed symbol. The schematic stage draws only from installed symbols, so a BOM row whose symbol is absent makes the run unwinnable after the BOM is fixed. The only remedy today is a manual `copperhead symbols fetch <LCSC-id>`, but the pipeline does not tell the user which part to fetch, and an agent that hits the gap fumbles: it either draws the wrong part or refuses in prose that names nothing actionable.

Three smaller gaps surround it. `verify_symbols` searches the schematic file's own folder for the project's imported symbols while `symbols fetch` (and the agent's `search_symbols`/`symbol_pins`) use the board/config anchor, so a project whose board and schematic sit in different folders reports a fetched library as not installed. `symbols fetch` accepts any LCSC id and imports whatever it resolves to, so a typo silently imports a different part. And the CLI ignores the global `--json` flag and always prints prose.

## What Changes

- **A new refusal kind, `missing-symbol`**: with `outcome: "refuse"`, a blocker may be `{kind: "missing-symbol", mpn, lcsc}`. The finish tool verifies it without a registry key (the part is required and absent by construction), carries it to the run result and the transcript event, and the summary prints the exact `copperhead symbols fetch <LCSC-id>` command. Such a stop is a human decision, like a verified constraint conflict, not a supervisor retry. A malformed `lcsc` is rejected field by field.
- **Stage 3 refuses a required part instead of substituting it**: the stage-3 prompt directs the agent to call `finish` with a `missing-symbol` blocker for each required MPN it cannot draw, so the pipeline stops and prints the fetch command. Design D1 (never substitute a required MPN) is preserved.
- **`verify_symbols` searches the same anchor as import**: the checker takes the project root and config, so a split-folder project verifies against the folder `symbols fetch` wrote to instead of the schematic's folder.
- **`symbols fetch --mpn <mpn>` verifies the imported part**: the imported symbol's name and `MPN` property are compared to the expected MPN (trimmed, upper-cased, spaces removed), and a mismatch fails naming both instead of importing the wrong part. The result reports the symbol name, MPN and LCSC property, and `--json` returns them as JSON with the review instruction.

## Capabilities

### Modified Capabilities

- `agent-core`: the `finish` blocker union gains `missing-symbol`; blocker parsing, verification, summary and run-refused event handle it.
- `create-pipeline`: stage 3 refuses with a `missing-symbol` blocker; `verify_symbols` and `symbols fetch` share the project symbol anchor, and `symbols fetch` gains `--mpn` and JSON output.

## Impact

- **Code**: `src/agent/context.ts` (`RefusalBlocker` union), `src/capabilities/handlers.ts` (`parseBlockers`, the finish schema and verification, `verify_symbols`), `src/agent/loop.ts` (blocker summary), `src/commands/stage-recovery.ts` (`classifyAttempt`, `renderDecisionStop`), `src/commands/create.ts` (stop handling, stage-3 prompt), `src/kicad/symlib.ts` (`verifySchematicSymbols` anchor), `src/kicad/sexp.ts` (export `property`), `src/commands/symbols.ts` (MPN verification, return shape), `src/cli.ts` (`--mpn`, `--json`).
- **Tests**: `test/refusal-blockers.test.ts` (verification, malformed LCSC id), `test/stage-recovery.test.ts` (classification, render, create stop), `test/symbol-fetch.test.ts` (MPN match/mismatch, properties, split-folder anchor).
- **Unchanged contracts**: the fetch remains the only network path and no agent tool runs it; design D1 (no silent substitution of a required MPN) is unchanged.
