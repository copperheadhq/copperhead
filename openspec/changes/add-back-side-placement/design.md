# Design: add-back-side-placement

## D1. Flip left-right, matching KiCad's programmatic path

KiCad has two flip directions, `LEFT_RIGHT` (board `x -> -x`) and `TOP_BOTTOM` (board `y -> -y`). The writer implements `LEFT_RIGHT`:

- `FOOTPRINT::SetLayerAndFlip`, the programmatic path that changes a footprint's layer, calls `Flip(..., FLIP_DIRECTION::LEFT_RIGHT)`.
- `PARAM<bool>("editing.flip_left_right", ...)` defaults to `static_cast<bool>(FLIP_DIRECTION::LEFT_RIGHT)` (false), and `JSON_SETTINGS` resets a missing parameter to that default, so a board with no saved setting flips left-right.
- The flip is in place: the footprint's position does not change.

The transform, verified against KiCad 10.0.8 `pcbnew` on the fixture:

- footprint rotation `R' = (180 - R) mod 360`;
- child local position `(x, y) -> (x, -y)`;
- stored pad angle `A' = (180 - A) mod 360`;
- stored text angle `A' = 180 - A`, kept in the input's half-turn (D5);
- `F.*` <-> `B.*` on the footprint, pad layer lists, graphics, text and zones;
- text on a back layer gains `(justify mirror)`.

Pad `rect_delta` and drill `offset` y values negate. Pad chamfer corners use KiCad's top-bottom mapping (`top_left` <-> `bottom_left`, `top_right` <-> `bottom_right`), which is what KiCad writes because the corners live in the pad's own frame. Custom-pad primitives mirror their points. Footprint zones are stored in board coordinates, so their points mirror about the footprint origin (`x -> 2*px - x`). The `(model ...)` block is unchanged.

## D2. Anchored splices, never a parse tree

The writer edits spans located by `src/kicad/spans.ts` and keeps every byte it does not change, like populate and `moveFootprint` (SPEC section 1.3). It rewrites only the `(layer ...)`, `(at ...)`, `(layers ...)`, `(justify ...)`, coordinate and chamfer spans that the flip changes. The read-only parser is not involved.

## D3. Flip before the move

The handler flips first, then calls `moveFootprint`. The requested `rotation` is therefore the final `(at ...)` rotation, which matches "place this part at x, y, rotation, on this side". Moving first and flipping after would silently replace the requested rotation with `180 - rotation`.

When `side` is omitted or equals the current side, the handler moves exactly as before.

## D4. A flip is its own inverse

Every step is an involution:

- layer swap, `180 - angle`, local y negation, `x -> 2*px - x`;
- adding `mirror` appends it as the last justify token, and removing it drops the token, the empty justify list, or the effects block the writer added;
- a footprint `(at x y)` with no rotation becomes `(at x y 180)`, and flipping back omits the zero angle again.

The tests assert byte identity on the fixture and on a synthetic footprint carrying graphics, custom pads, chamfers, text and a zone.

## D5. Text angles keep their half-turn

KiCad stores a text angle in a half-turn: `0..180` on a canonical board. Flipping negates the angle and then normalizes to that half-turn. The fixture stores some text at `270`, which KiCad itself would canonicalize to `90` on save. The writer instead keeps the input's half-turn: canonical `0..180` text matches KiCad (`0 -> 0`, `45 -> 135`, `90 -> 90`), while `270` stays `270`, so a flip back restores the original bytes. Both values render the same text.

## D6. Text mirroring follows the new layer

`(justify mirror)` is added only when the new layer is a `B.*` layer. A user-layer text (`Cmts.User`) mirrors its position but keeps its justification, as KiCad does. A hidden property on `F.Fab` becomes `B.Fab` and gains the mirror token, matching KiCad's own flip.

## Risks

- KiCad's save-time canonicalization (`-90` versus `270`, `-6.600001` rounding) means the writer is semantically equal to KiCad, not byte-equal. Tests compare DRC, pcb-ir, and the transform's involutions; the KiCad comparison is a manual check.
- Custom pads and footprint zones are rare in the fixture. The synthetic text test covers them; the DRC test covers a populated stock board.
- A footprint group or a non-graphical child the writer does not know keeps its bytes. The issue's scope is layers, pads, graphics, text and zones; a later change can extend the writer if KiCad adds a new child.
