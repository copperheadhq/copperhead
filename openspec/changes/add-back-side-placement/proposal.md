# Proposal: add-back-side-placement

## Why

Issue #544: copperhead can place parts only on the front side. Double-sided assembly is common (decoupling caps under an MCU, connectors on the back, tight enclosures), but the layout stage has no supported way to put a part on the back.

The limit is structural. Populate copies each library footprint as the library defines it, which is front-side (`F.*` layers). `move_footprint` takes only `ref`, `x`, `y` and `rotation`, and `moveFootprint` moves the footprint and turns its pads, text and zones without changing layers or mirroring geometry. The stage-5 prompt therefore tells the agent to place parts only with `move_footprint`, and a hand edit with `edit_file` is the exact error-prone path #314 exists to prevent.

Parts of the back side already work: routing uses both copper layers, and the PCB model has a `front` / `back` side for each component, read from the footprint's layer. The missing piece is a deterministic flip writer and a way for the layout stage to request it.

## What Changes

- **Optional `side` on `move_footprint`.** `side: "front" | "back"` flips the part when it names the other side; omitted keeps the current side. The flip happens before the move, so `rotation` is the final footprint rotation.
- **A deterministic flip writer** in `src/kicad/populate.ts`. It mirrors the part the way KiCad's own left-right flip does, using anchored splices only: every `F.*` layer becomes its `B.*` match and the reverse on the footprint, pad layer lists, graphics, text and zones; pad and graphic positions mirror; pad and text angles become `180 - angle`; text on a copper or side layer toggles `(justify mirror)`. A flip followed by a flip back restores the board bytes.
- **Stage-5 prompt guidance.** The layout stage learns that a part may go on the back with `move_footprint`, for example a decoupling cap under an IC on a two-layer board.
- **Tests.** Flip a fixture part, confirm DRC stays clean and the pcb-ir importer reads it as `back`, confirm flip-twice byte identity, and compare the result with a KiCad-flipped board where practical.

Out of scope: flipping a part during populate; back-side placement for parts excluded from the board; changing the RFC 11 back-side normalization (task 4.1 of `add-pcb-import`); routing changes.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `create-pipeline`: `move_footprint` accepts an optional side and flips the part the way KiCad does; the layout-draft prompt may place parts on the back.

## Impact

- `src/kicad/populate.ts`: `flipFootprint`, `footprintSide`, and a shared footprint lookup.
- `src/capabilities/handlers.ts`: the `side` input, validation, flip-before-move, and the result message.
- `src/commands/create.ts`: the stage-5 prompt.
- `openspec/specs/SPEC.md`: AC-15.42.
- Tests: a new `test/board-flip.test.ts` plus handler coverage.
