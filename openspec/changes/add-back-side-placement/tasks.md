# Tasks: add-back-side-placement

## 1. Spec

- [x] 1.1 Update `openspec/specs/SPEC.md` AC-15.42: `move_footprint` takes an optional `side`, flips the part with KiCad's left-right transform, restores the bytes on a flip back, passes DRC without `lib_footprint_mismatch`, and imports as `back`.
- [x] 1.2 Add the `create-pipeline` delta spec with the flip scenarios.
- [x] 1.3 `openspec validate add-back-side-placement` passes.

## 2. Flip writer (`src/kicad/populate.ts`)

- [x] 2.1 Extract the footprint lookup shared by `moveFootprint` and the new writer; keep the existing error messages.
- [x] 2.2 `footprintSide(boardText, ref)` reads the footprint's `(layer ...)` and returns `front` or `back`, refusing a footprint with no copper side.
- [x] 2.3 `flipFootprint(boardText, ref)` mirrors the part left-right with anchored splices: footprint layer and rotation, pad `at`/`layers`/`rect_delta`/`offset`/`chamfer`/primitives, property and `fp_text` `at`/`layer`/`effects`, `fp_line`/`fp_rect`/`fp_circle`/`fp_arc`/`fp_poly`, and footprint zones in board coordinates.
- [x] 2.4 Side-layer text toggles `(justify mirror)`; removing it drops the token, the empty justify list, or the effects block the writer added.
- [x] 2.5 Unit tests: fixture flip, flip-twice byte identity, synthetic graphics/custom pads/chamfers/text/zone, text with existing justify and no effects.

- [x] 2.6 Match KiCad's flip of unlocked and justified text, keep the sign of a negative angle, give an added effects block the 1.27 mm font, and refuse padstacks and dimensions, with tests for each.
- [x] 2.7 Flip plural graphic layer lists, pad tenting and text-box angle order as KiCad does; refuse images, barcodes, tables and inner-layer use on multi-layer boards.

## 3. Tool (`src/capabilities/handlers.ts`)

- [x] 3.1 Add optional `side` (`front` / `back`) to the `move_footprint` schema and validate it.
- [x] 3.2 Flip before the move when the requested side differs; keep the load probe and revert.
- [x] 3.3 Update the description and result message.
- [x] 3.4 Handler tests: omitted side keeps the side, `back` flips, `front` flips back, the same side is a no-op, an unknown side is refused.

## 4. Prompt

- [x] 4.1 Add back-side placement guidance to the stage-5 prompt in `src/commands/create.ts` (decoupling caps under an IC, connectors on the back).

## 5. Verification

- [x] 5.1 Integration test on a populated board: flip a part, DRC has no `lib_footprint_mismatch` or `nonmirrored_text_on_back_layer`, and the pcb-ir importer reads `side: back`.
- [x] 5.2 Compare the writer's result with a KiCad-flipped board by hand and record the outcome in the PR manual-test log.
- [x] 5.3 `npm run typecheck`, `npm run build`, `npm test`, `npm run lint:md` pass.
