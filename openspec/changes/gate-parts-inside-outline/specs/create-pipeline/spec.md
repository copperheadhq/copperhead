# Spec Delta

## ADDED Requirements

### Requirement: Layout-draft parts lie on the board

The layout-draft stage SHALL complete only when every copper pad of every footprint has its centre inside the board's Edge.Cuts outline, in addition to the strict completion contract (AC-15.46). Non-plated holes SHALL be left out, and a board with no outline SHALL be left to DRC. `check`/`verify` SHALL NOT apply this rule.

#### Scenario: A part moved off the board does not complete

- **WHEN** the agent moves a populated part below the board outline, DRC passes, and LAYOUT.md has its Draft quality section
- **THEN** the layout-draft stage is not complete, and the contract gap names the part and each of its pads outside the outline, and says to move it inside with `move_footprint` or grow the outline within the brief's envelope

#### Scenario: A rotated part straddling the edge

- **WHEN** a two-pad part turned 90° sits 0.5 mm inside the top edge, so one pad centre lies past it
- **THEN** only that pad is named, since a pad's position turns with its footprint

#### Scenario: A cutout counts as off the board

- **WHEN** the outline is an L drawn with lines and a part sits in the missing corner
- **THEN** that part's pads are named, and a part on the board's own area is not

#### Scenario: A connector's peg past the edge

- **WHEN** a connector's non-plated locating peg lies outside the outline while its copper pads are inside
- **THEN** nothing is named

#### Scenario: Real boards raise nothing

- **WHEN** the rule is run on the routing survey's golden boards
- **THEN** no pad is named on any of them

#### Scenario: A pad near a curved edge

- **WHEN** a pad centre lies 0.3 mm inside a round board's edge, between two of the 32 points a coarse sampling of the circle would use
- **THEN** nothing is named, since curves are judged to within 0.005 mm

#### Scenario: A cutout a footprint draws

- **WHEN** a footprint turned 90° draws a slot on Edge.Cuts, and another part's pad sits in that slot
- **THEN** that pad is named, the slot turned into board coordinates with its footprint
