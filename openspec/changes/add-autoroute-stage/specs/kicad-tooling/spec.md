# kicad-tooling delta spec

## ADDED Requirements

### Requirement: Board routing on a scratch copy

The system SHALL route a board by running an external autorouter on a scratch copy of it, placed beside copies of the project's `.kicad_pro` and `.kicad_dru` so net-class widths, clearances and custom rules apply. It SHALL return the routed board text and a report, and SHALL NOT write the design file itself. It SHALL NOT reach the network.

#### Scenario: Routing a placed board (AC-24.1)

- **WHEN** the router runs on a placed, unrouted board whose project sets a net class with a 0.5 mm track width
- **THEN** it returns board text whose new tracks on that class's nets are 0.5 mm wide, with the unrouted count and DRC result of the routed copy, and the design file's bytes are unchanged

#### Scenario: No network (AC-24.2)

- **WHEN** the router runs with networking disabled
- **THEN** it completes, or fails for a reason other than the network

### Requirement: Only new copper is spliced into the board

The routed text SHALL differ from the original only by the track, arc and via items the router added, inserted before the board's closing parenthesis, and by refreshed pour fills. Every other byte of the original, including its format version, footprints, pads, nets and existing copper, SHALL be unchanged. Before returning, KiCad SHALL load the spliced text back with the same unrouted count and DRC findings as the routed copy, or the routing fails, naming the difference.

#### Scenario: Footprints and pads keep their bytes (AC-24.3)

- **WHEN** a board is routed
- **THEN** every footprint block and every line outside the inserted copper and pour fills is byte-identical to the original, and the board's version header is unchanged

#### Scenario: Existing tracks are kept (AC-24.4)

- **WHEN** a board that already holds hand-routed tracks is routed
- **THEN** those tracks are byte-identical in the result, and the router routes only the remaining connections

#### Scenario: A bad splice is refused (AC-24.5)

- **WHEN** the spliced text, read back through KiCad, has more unrouted connections or DRC findings than the routed copy
- **THEN** routing fails, names the difference, and returns no board text

### Requirement: Router availability is detected and named

Before routing, the system SHALL check that a `pcbnew` module able to export and import Specctra files, a Java runtime, and the autorouter itself are present. When any is missing, routing SHALL fail with a distinct "router unavailable" result. That result SHALL name what is missing and how to install it, and SHALL hold no absolute path. Running the router SHALL NOT download it.

#### Scenario: No Java runtime (AC-24.6)

- **WHEN** no Java runtime is installed
- **THEN** routing reports "router unavailable", names the Java runtime and the version it needs, and runs no export

#### Scenario: No router configured (AC-24.7)

- **WHEN** Java is installed but no autorouter jar is configured or found
- **THEN** routing reports "router unavailable" and names the config key and the environment variable that point at the jar

### Requirement: Router runs are bounded and reproducible

The router SHALL run with a configured thread count, pass limit and wall-clock timeout. A router that exceeds the timeout SHALL be killed, with its child processes, and the result SHALL be a routing failure naming the limit. The router's version, thread count, pass limit and the hashes of the exported and imported interchange files SHALL be returned with every result.

#### Scenario: A hung router is stopped (AC-24.8)

- **WHEN** the router does not exit within `router.timeoutSec`
- **THEN** it is killed, routing fails naming the timeout, and the design file is unchanged

#### Scenario: Run identity is returned (AC-24.9)

- **WHEN** routing completes
- **THEN** the result carries the router version, threads, pass limit, and the DSN and SES hashes

### Requirement: Power nets are routed wider than the minimum

Routing SHALL route each power net (one with a power pin, or named like a supply or ground) that is still in the Default net class at the widest of the board's predefined track widths, or twice the class's width when it defines none, that fits the net's smallest pad and is at most 1 mm. A net in a class of its own SHALL keep that class's width, and no net SHALL be routed narrower than its class. The result SHALL name the nets widened and the power nets left at the minimum.

#### Scenario: A supply in the Default class is widened (AC-24.29)

- **WHEN** a board with no predefined track widths routes a GND net in its 0.25 mm Default class, whose smallest pad is 0.6 mm wide
- **THEN** the GND net's new tracks are 0.5 mm, and the result names GND at 0.5 mm

#### Scenario: A chosen class is kept (AC-24.29)

- **WHEN** the GND net is in a 0.5 mm Power class the designer set
- **THEN** its tracks are 0.5 mm and the result names no net widened

#### Scenario: Widening that breaks the route is dropped (AC-24.29)

- **WHEN** the route with widened power nets adds a DRC finding
- **THEN** the board is routed once more with every net at its class's width, the better of the two routes is kept, and the result names the power nets left at their class's width

#### Scenario: A pad too narrow keeps the minimum (AC-24.29)

- **WHEN** a power net's smallest pad is narrower than any wider width
- **THEN** it is routed at its class's width, and the result names it as a power net left at that width

### Requirement: Ground pours are stitched across layers

Routing SHALL, unless configured off, stitch each ground net's pour that fills two or more layers with a grid of through vias, only where that pour covers the via on two or more layers and no other net's pour or item is within its clearance, and SHALL join a piece of pour that touches nothing of its net to a piece of the same net on another layer. The step SHALL be undone when it would add a DRC finding.

#### Scenario: Two-sided ground pour (AC-24.30)

- **WHEN** a board with GND poured over both sides is routed
- **THEN** GND vias are added on a grid inside both fills, the route adds no DRC finding, and the result counts them

#### Scenario: One-sided pour (AC-24.30)

- **WHEN** GND is poured on one side only
- **THEN** no ground vias are added

#### Scenario: Turned off (AC-24.30)

- **WHEN** `router.groundVias` is false
- **THEN** no ground vias are added

