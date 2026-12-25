# gate-parts-inside-outline: Design

## Context

`layoutDraftGap` is the layout-draft stage's completion contract, and the in-run `finish` gate asks it too. It checks the Draft quality section, then the board against the schematic, then DRC, then the routing label. KiCad 10's DRC has no "footprint outside board" check, and `copper_edge_clearance` only finds copper within the clearance of an Edge.Cuts item. Populate packs parts inside the outline, and so is always on the board. Only the agent's own `move_footprint` calls and outline edits can leave a part off it.

## Goals / Non-Goals

**Goals:**
- A layout-draft stage never completes with a part off the board, and the agent is told which pads and how to fix it.
- No false refusals on real boards: outlines made of arcs, polygons and cutouts, and connectors that overhang the edge.

**Non-Goals:**
- Changing `check`/`verify` or `run_drc` output. A user's own board may keep a footprint outside the outline on purpose, for example a panel fiducial or a part parked during an edit.
- Checking courtyards or bodies against the edge. Edge connectors overhang it by design.

## Decisions

- **Pad centres, not courtyards.** A USB-C receptacle or edge-launch connector overhangs the outline by design, but its copper pads are on the board. A copper pad centred outside the outline is never intended, since it would be milled away. Testing the centre and not the whole pad keeps a pad that straddles a routed edge, like a castellation, out of scope.
- **Non-plated holes are skipped.** A connector's locating peg or a mounting slot can legitimately sit past the edge.
- **Reuse populate's outline geometry, with curves sampled finely.** `outlineSegments` turns every Edge.Cuts shape into segments, and `insideOutline` is an even-odd test that counts cutouts. Populate keeps its coarse sampling (32 chords per circle, 16 per arc): chords lie inside the edge, which is the conservative side for packing. A gate cannot use it. On a 100 mm-radius board a 32-gon's chord sits 0.48 mm inside the edge, so a valid pad near it would be named (review of #596). The gate samples each curve with enough chords that none strays more than 0.005 mm from it (`GATE_SAGITTA`), capped at 4,096 per curve.
- **Footprint cutouts count.** A footprint can draw board edge itself, such as a connector's slot or a mid-mount cutout. Its `fp_*` Edge.Cuts drawings are turned into board coordinates with the pads' transform and added to the outline, so a pad parked in such a slot is named (review of #596).
- **Pad transform.** A pad's `(at px py)` is relative to its footprint. Board position = footprint origin + (px·cos θ + py·sin θ, −px·sin θ + py·cos θ): KiCad's Y points down, and a positive θ turns counter-clockwise on screen. This was checked against KiCad's own IPC-D-356 export of the HackRF One board: 1,343 uniquely numbered pads at rotations in 45° steps from −135° to 180°, with a largest difference of 0.0017 mm.
- **Placed in the gate, before DRC.** A text read is cheaper than a DRC run, and the gate checks cheapest first. It runs after the schematic comparison, so a missing part is still reported as a missing part.
- **Scope: the layout-draft gate only.** Because `finish` asks the same gate, the agent hears it in-run, and the pipeline's route step, which runs only after `finish`, never routes a board with a part off it.

## Risks / Trade-offs

- A run that wants a part outside the outline, such as a test coupon or a break-away tab, cannot finish layout-draft. The brief's envelope can include the tab, and the gap says to grow the outline. In stage 5 an off-board part has been a bug, never a choice.
- The survey's 11 real golden boards and every routing and zone fixture report no pad outside their outline, so the rule raises no false positives on them.
