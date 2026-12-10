# gate-parts-inside-outline: Proposal

## Why

Stage 5 (`layout-draft`) can complete with parts placed outside the board outline (#594). In a live `create` run, the agent left R2 and R3 about 2.6 mm below the outline's bottom edge. KiCad's DRC reported nothing, because its `copper_edge_clearance` check only measures copper near an Edge.Cuts item, and nothing else in its DRC checks that a footprint is on the board. The stage gate relies on DRC, so it passed. The router could not reach those pads, so it labelled 4 connections unrouted, and every later stage went green on a board whose Gerbers would leave two resistors outside the edge cut.

## What Changes

- **The layout-draft completion contract also requires every copper pad of every footprint to lie inside the Edge.Cuts outline.** Each pad centre is turned by its footprint's rotation into board coordinates and tested against the outline: a rectangle, lines, arcs, circles or polygons, with cutouts counted even-odd. The gap names each part and pad outside it and the fix: move it with `move_footprint`, or grow the outline within the brief's envelope. Non-plated holes are left out, and a board with no outline is left to DRC.
- **The Stage 5 prompt** says every part's pads stay inside the outline, and that DRC does not check this but the gate does.

`check`/`verify` is unchanged: the rule applies only to the board `create` lays out, not to every board copperhead reads.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `create-pipeline`: the layout-draft completion contract (AC-15.38) gains the on-board rule (AC-15.46), and the Stage 5 prompt says so.

## Impact

- `src/kicad/populate.ts`: `padsOutsideOutline`, built on populate's existing outline geometry (`outlineSegments`, `insideOutline`).
- `src/commands/create.ts`: `layoutDraftGap` checks it after the schematic comparison and before DRC; the Stage 5 prompt.
- `openspec/specs/SPEC.md`: AC-15.46.
- Tests: `test/pads-outside-outline.test.ts`, and a new case in the AC-15.38 block of `test/board-populate.test.ts`.
