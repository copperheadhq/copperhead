# Tasks

## 1. Gate

- [x] 1.1 `padsOutsideOutline` in `src/kicad/populate.ts`: copper pad centres turned into board coordinates, tested against `outlineSegments` with `insideOutline`, with non-plated holes skipped and no outline giving none
- [x] 1.2 `layoutDraftGap` refuses a board with any pad outside the outline, naming parts and pads and the fix, after the schematic comparison and before DRC (AC-15.46)
- [x] 1.3 Stage 5 prompt: every part's pads stay inside the outline; DRC does not check it, the gate does

## 2. Verification

- [x] 2.1 Unit tests (`test/pads-outside-outline.test.ts`): a part below the outline, a straddling part, rotation by 90° and 270°, an L-shaped line outline, an NPTH peg, no outline
- [x] 2.2 Integration test (`test/board-populate.test.ts`, AC-15.38 block): a part moved off the populated board passes DRC, does not complete the stage, and the gap names it; moved back, it completes. The test fails on `main`
- [x] 2.3 Pad transform checked against KiCad's IPC-D-356 export on the HackRF One golden board (1,343 pads, every rotation); no pad named on the 11 survey golden boards, the route and zone fixtures, or the reference boards
- [x] 2.4 Run B's board from the #594 run: R2 and R3, and nothing else, are named

## 3. Spec

- [x] 3.1 SPEC.md AC-15.46, and AC-15.38's list of failures points to it

## 4. Review of #596

- [x] 4.1 Curves judged to within 0.005 mm in the gate (populate keeps its coarse sampling); a near-edge circle and arc test that fails with coarse sampling
- [x] 4.2 Footprint Edge.Cuts drawings join the outline in board coordinates; a test with a slot in a footprint turned 90°
