# pcb-score — Delta Spec

## ADDED Requirements

### Requirement: Deterministic PCB health analysis (`src/kicad/pcb-score.ts`)
Copperhead SHALL provide a deterministic, read-only PCB analyzer and scorer over `.kicad_pcb` geometry (`src/pcb-ir/import-kicad.ts`) that produces structured findings, skipped-family notices, per-metric scores, and a 0–100 composite score without calling any LLM, opening any network connection, invoking `kicad-cli`, or mutating design files.

#### Scenario: Identical board yields identical score
- **WHEN** the PCB scorer runs twice against the same `.kicad_pcb` and repo context
- **THEN** both runs produce byte-identical composite scores, metric breakdowns, and finding lists

#### Scenario: Error finding caps the composite score
- **WHEN** a board passes cosmetic placement heuristics but has an `error`-severity finding (such as a severely distant decoupling capacitor or bottlenecked power trace)
- **THEN** the reported composite is capped below the clean floor and `cap` names the applied ceiling and reason

### Requirement: Decoupling capacitor proximity check (`decoupling-distance`)
For capacitors bridging a power rail and a ground net near an integrated circuit, the analyzer SHALL measure the pad-to-IC-power-pin distance in millimeters and report findings when distance or via count exceeds the configured threshold, naming the capacitor refdes, IC refdes, pin, power net, and measured distance.

#### Scenario: Distant decoupling capacitor is reported
- **WHEN** capacitor `C4` decouples `U1` pin `VCC` across net `3V3` at 18.4 mm from the IC pad (above the clean threshold)
- **THEN** the analyzer emits a `decoupling-distance` finding naming `C4`, `U1`, `3V3`, and the measured distance in mm

### Requirement: Power-net width and via bottleneck check (`ampacity-neckdown`)
On routed boards, the analyzer SHALL inspect connected trace segments and vias on power nets (and any net named by an existing `.copperhead/constraints.json` constraint with `kind: "track-width"` and `min` in mm) and SHALL report narrowest-segment width bottlenecks (segment widths below the constrained `min`, or below the configured neck-down ratio of the net's dominant/median width) and single-via bottlenecks, naming the net, measured minimum width in mm, and location. Arbitrary electrical current budgets are deferred; only geometric widths and existing `track-width` (`min` mm) constraints apply in this milestone. On boards with no routed tracks on power nets, routing-dependent checks SHALL be listed in `skipped` cleanly.

#### Scenario: Power rail necks down to thin trace
- **WHEN** net `3V3` is routed predominantly at 0.5 mm (or constrained by `kind: "track-width"`, `min: 0.5`) and narrows through a 0.15 mm segment between pads
- **THEN** the analyzer emits an `ampacity-neckdown` finding naming `3V3` and reporting the 0.15 mm bottleneck

### Requirement: Differential pair skew and symmetry check (`diff-pair-skew`)
On routed boards containing complementary differential net pairs (`*_P`/`*_N`, `DP`/`DM`, `TX+`/`TX-`), the analyzer SHALL measure total routed copper length per net and via count per net and SHALL report pairs whose absolute length mismatch or via asymmetry exceeds the configured threshold.

#### Scenario: Skewed USB differential pair is flagged
- **WHEN** `USB_DP` and `USB_DM` are routed with a 4.5 mm length difference
- **THEN** the analyzer emits a `diff-pair-skew` finding naming both nets and the 4.5 mm delta

### Requirement: Critical placement hygiene (`placement-hygiene`)
The analyzer SHALL evaluate connector proximity to the `Edge.Cuts` outline boundary and crystal proximity to connected IC pins, reporting findings naming the affected refdes and measured clearance or distance in mm. When a readable board has no closed `Edge.Cuts` outline, the connector-edge check SHALL be recorded in `skipped` rather than failing the run, while all other checks proceed normally.

#### Scenario: Distant crystal is flagged
- **WHEN** crystal `Y1` is placed farther than the crystal-proximity threshold from its connected MCU pins
- **THEN** the analyzer emits a `placement-hygiene` finding naming `Y1` and the measured distance in mm

#### Scenario: Readable board without closed Edge.Cuts outline skips connector-edge cleanly
- **WHEN** `score pcb` runs on a readable `.kicad_pcb` that has components and traces but no closed `Edge.Cuts` outline
- **THEN** the connector-edge check is listed under `skipped` cleanly and remaining metrics still score and exit `0`
