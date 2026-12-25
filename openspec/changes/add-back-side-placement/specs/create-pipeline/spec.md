# create-pipeline delta spec

## MODIFIED Requirements

### Requirement: Footprints move with their pads

Layout SHALL place parts with the spec-gated `move_footprint` tool (refdes, x, y, optional absolute rotation, optional side). The tool SHALL move the footprint to x, y and set its rotation, adding the rotation change to every pad, property, and text angle, since KiCad stores those as absolute, and SHALL move and turn its zones, which KiCad stores in board coordinates. When `side` is `back` and the part is on the front, or `side` is `front` and the part is on the back, the tool SHALL first flip the part in place the way KiCad's left-right flip does: every `F.*` layer becomes its `B.*` match and the reverse on the footprint, pad layer lists, graphics, text, zones, and points; pad, graphic, and point positions mirror; pad angles become `180 - angle`; text angles become `180 - angle` in the input's half-turn (`360 - angle` for text unlocked from keep-upright); keep-upright text at an angle in `(0, 180]` swaps left with right and top with bottom in its justification; each pad's tenting moves to the other side; and every text on a copper or side layer toggles `(justify mirror)`, so canonical front text comes to the back mirrored. A footprint with per-layer padstack copper, a dimension, an image, a barcode or a table, or one that uses inner copper layers on a board that has them, SHALL NOT be flipped: the tool refuses and leaves the board as it was. When `side` is omitted or already current, the tool SHALL NOT flip. A flip followed by a flip back SHALL restore the board bytes. A moved or flipped part SHALL pass DRC without `lib_footprint_mismatch`, and the pcb-ir importer SHALL read a flipped part as `back`. The layout-draft prompt SHALL allow back-side placement through this tool. A footprint that does not match its library is never excused as library-intrinsic. Omitting `rotation` keeps the current one, except that changing side without it turns rotation R into `180 - R` (mod 360).

#### Scenario: A part is placed on the back (AC-15.42)

- **WHEN** layout calls `move_footprint` with `side: "back"` for a front-side part
- **THEN** the footprint and its pads, graphics, text, and zones use `B.*` layers, the geometry is mirrored the way KiCad flips it, DRC has no `lib_footprint_mismatch` or `nonmirrored_text_on_back_layer`, and the pcb-ir importer reads the part as `back`

#### Scenario: A part is brought back to the front (AC-15.42)

- **WHEN** layout calls `move_footprint` with `side: "front"` for a back-side part
- **THEN** the footprint and its pads, graphics, text, and zones use `F.*` layers again, and the back-side mirror token is removed

#### Scenario: A flip is reversible (AC-15.42)

- **WHEN** the flip writer runs twice on the same footprint
- **THEN** the board is byte-identical to the board before the first flip

#### Scenario: Unlocked and justified text flips as KiCad flips it (AC-15.42)

- **WHEN** a flipped footprint has text unlocked from keep-upright at 90, and keep-upright `(justify left)` text at 45
- **THEN** the first is written at 270, and the second at 135 with `(justify right mirror)`

#### Scenario: A footprint the writer cannot flip is refused (AC-15.42)

- **WHEN** layout calls `move_footprint` with the other `side` for a footprint with per-layer padstack copper, a dimension, an image, a barcode or a table, or with inner-layer items on a board with inner copper
- **THEN** the tool reports the part was not moved, and the board is unchanged

#### Scenario: Omitted side keeps the current side (AC-15.42)

- **WHEN** layout calls `move_footprint` without `side`
- **THEN** the part keeps its current side and is moved and rotated as before
