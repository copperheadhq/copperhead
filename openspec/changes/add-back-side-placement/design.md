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
- text on a copper or side layer toggles `(justify mirror)`;
- `(layers ...)` lists on graphics and pad tenting change sides too.

Pad `rect_delta` and drill `offset` y values negate. Pad chamfer corners use KiCad's top-bottom mapping (`top_left` <-> `bottom_left`, `top_right` <-> `bottom_right`), which is what KiCad writes because the corners live in the pad's own frame. Custom-pad primitives mirror their points. Footprint zones are stored in board coordinates, so their points mirror about the footprint origin (`x -> 2*px - x`), and so does a footprint `(point ...)`, which is stored the same way. The `(model ...)` block is unchanged.

## D2. Anchored splices, never a parse tree

The writer edits spans located by `src/kicad/spans.ts` and keeps every byte it does not change, like populate and `moveFootprint` (SPEC section 1.3). It rewrites only the `(layer ...)`, `(at ...)`, `(layers ...)`, `(justify ...)`, coordinate and chamfer spans that the flip changes. The read-only parser is not involved.

## D3. Flip before the move

The handler flips first, then calls `moveFootprint`. The requested `rotation` is therefore the final `(at ...)` rotation, which matches "place this part at x, y, rotation, on this side". Moving first and flipping after would silently replace the requested rotation with `180 - rotation`.

When `side` is omitted or equals the current side, the handler moves exactly as before.

## D4. A flip is its own inverse

Every step is an involution:

- layer swap, `180 - angle`, local y negation, `x -> 2*px - x`;
- a footprint or pad angle written negative stays in `-180..180`, one written positive in `0..360`, so `-90` comes back as `-90`;
- adding `mirror` appends it as the last justify token, and removing it drops the token, the empty justify list, or the effects block the writer added (`(effects (font (size 1.27 1.27)) (justify mirror))`: 1.27 mm is the size KiCad loads effects-less text at, while an effects block without a font loads at 1.524 mm);
- a footprint `(at x y)` with no rotation becomes `(at x y 180)`, and flipping back omits the zero angle again.

The tests assert byte identity on the fixture and on a synthetic footprint carrying graphics, custom pads, chamfers, text and a zone.

## D5. Text angles keep their half-turn

KiCad stores a text angle in a half-turn: `0..180` on a canonical board. Flipping negates the angle and then normalizes to that half-turn. The fixture stores some text at `270`, which KiCad itself would canonicalize to `90` on save. The writer instead keeps the input's half-turn: canonical `0..180` text matches KiCad (`0 -> 0`, `45 -> 135`, `90 -> 90`), while `270` stays `270`, so a flip back restores the original bytes. Both values render the same text when it is centered.

For keep-upright text at an angle in `(0, 180]`, KiCad's `180 - angle` flip crosses the half turn, so it also swaps left with right and top with bottom in `justify`; the writer does the same. Text unlocked from keep-upright (`(unlocked yes)`, or a trailing `unlocked` in its `at`) is drawn at its stored angle, so it takes `360 - angle` and keeps its justification. A negative angle stays negative.

## D6. Text mirroring toggles

KiCad's flip toggles the mirror flag of every text on a copper or side layer, so the writer does the same: canonical front text gains `(justify mirror)` on the back, and text written with the opposite flag keeps the opposite flag, which also restores its bytes on the flip back. A user-layer text (`Cmts.User`) mirrors its position but keeps its justification.

## D7. Refuse what the writer cannot flip

KiCad's flip swaps the per-layer copper of a `padstack` and moves a footprint `dimension` to the other side. Both are rare in the stock library, so the writer refuses such a footprint, and `move_footprint` reports it as not moved, instead of writing a part that no longer matches its library. Images, barcodes and tables are refused for the same reason. So is a footprint that uses `In*.Cu` on a board with inner copper layers, since the matching layer depends on the stackup.

## Risks

- A flip cannot tell an effects block it added from an identical hand-written one, or an explicit zero footprint or pad angle from an omitted one: those two spellings are not byte-restored.

- KiCad's save-time canonicalization (`-90` versus `270`, `-6.600001` rounding) means the writer is semantically equal to KiCad, not byte-equal. Tests compare DRC, pcb-ir, and the transform's involutions; the KiCad comparison is a manual check.
- Custom pads and footprint zones are rare in the fixture. The synthetic text test covers them; the DRC test covers a populated stock board.
- A footprint group or a non-graphical child the writer does not know keeps its bytes. The issue's scope is layers, pads, graphics, text and zones; a later change can extend the writer if KiCad adds a new child.
