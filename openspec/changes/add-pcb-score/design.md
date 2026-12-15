# add-pcb-score: Design

## Context

`copperhead score schematic` (`src/kicad/score.ts`, `src/kicad/legibility.ts`) established the pattern for deterministic quality scoring in Copperhead: unambiguous physical heuristics produce structured findings, an error-severity finding caps the composite score below a clean floor, and neither the checker nor the scorer runs an LLM, opens a network socket, mutates design files, or invokes `kicad-cli`.

On the PCB side, `src/pcb-ir/import-kicad.ts` (`importKicadBoard`) already compiles `.kicad_pcb` files into structured `LayoutInput` records (`board`, `footprints`, `components`, `routing.traces`, `routing.vias`, `routing.zones`), and `src/pcb-ir/geometry.ts` provides pure nanometer/rotation math (`composePose`, `rotatePoint`, `distanceNm`, `mm`). That lets PCB health scoring build directly on a proven read-only representation without touching s-expression serialization or duplicating parser code.

## Goals / Non-Goals

**Goals:**

- Score placement and copper-routing quality deterministically (`0`–`100` composite plus per-metric breakdown and concrete findings naming refdes, pins, nets, and measured values in mm).
- Keep the implementation strictly read-only, LLM-free, network-free, and `kicad-cli`-free.
- Mirror `copperhead score schematic` conventions (`--file`, `--json`, advisory exit code `0`, `formatScore` readability) so users and agents see one consistent `score` interface.
- Give `create` Stage 5 (`layout-draft`) and `copperhead route` measurable feedback on decoupling placement, power-track bottlenecks, and differential-pair skew.

**Non-Goals:**

- No full EM field solver, 3D thermal FEA, or stackup impedance calculator (external manufacturer impedance calculators and future openEMS integrations cover that domain).
- No gating failure in `copperhead check`: like `legibility` (`AC-16.25`), `pcbScore` is strictly advisory in milestone 1 so existing DRC-passing repositories never break unexpectedly.
- No copper modification or autorouting retries inside `score pcb` (reporting only; the agent or `auto_route` acts on the findings).

## Decisions

- **D1: Reuse `importKicadBoard` from `src/pcb-ir/import-kicad.ts` as the sole board geometry reader.** `importKicadBoard` already handles KiCad coordinate transforms, pad geometry, trace segments, vias, zones, and `Edge.Cuts` outlines, and surfaces unrepresentable items in `lossy` without mutating files. Alternative: add a second `.kicad_pcb` track/pad walker in `src/kicad/sexp.ts` — rejected to avoid duplicating coordinate math and sexp parsing.
- **D2: Degrade gracefully when schematic or BOM context is absent (`--file` mode).** When a repo schematic and `BOM.md` exist, `pcb-score.ts` uses `listSymbols`/`pinNets` and BOM values to identify ICs, decoupling capacitors (`C*` across a power rail and `GND`), and crystals (`Y*`/`X*`). Under standalone `--file <board.kicad_pcb>` without a repo, reference-prefix and net-name heuristics (`VDD`/`VCC`/`3V3`/`GND`, `USB_D+`/`D-`) still operate, and checks needing missing schematic context report cleanly in `skipped` rather than failing.
- **D3: Graph walk for power-net ampacity (`ampacity-neckdown`).** Model traces (`traces`) and vias (`vias`) of each power net as a connected graph between component pads. Report both the narrowest continuous copper segment along any pad-to-pad path and single-via bottlenecks on nets above threshold widths or `.copperhead/constraints.json` `track-width` / current budgets. Ignore unrouted boards cleanly by marking routing-dependent metrics (`ampacity-neckdown`, `diff-pair-skew`) as skipped rather than emitting false defects on unrouted Stage 5 placements.
- **D4: Error-cap rule parity with `score schematic`.** Critical physical defects (`error` severity, such as extreme decoupling distance on a placed board or severe power-trace neck-down below 50% of the net's nominal width) cap the composite score below a clean floor (e.g., `40/100`), ensuring an obvious physical hazard never scores 90/100. Findings expose per-family thresholds configurable via `.copperhead/config.json` (`pcbScore`) mirroring `config.legibility`.
- **D5: Expose `score_pcb` unconditionally in `src/capabilities/index.ts`.** Like `score_schematic` and `run_drc`, `score_pcb` is read-only (`gate: () => true`, `viewHint: 'diagnostic'`) so the agent can inspect board health before proposing or validating changes.

## Risks / Trade-offs

- [Heuristic false positives on specialized analog/RF layouts] → Keep `score pcb` advisory (`exit 0` and non-gating in `check`), emit exact measured values so humans can judge context, and allow per-family `off` / threshold overrides in `.copperhead/config.json`.
- [Partially routed or unrouted Stage 5 boards skewing trace metrics] → Detect zero-trace boards (or unrouted pairs) explicitly and skip routing-only metrics until copper is present, keeping placement metrics (`decoupling-distance`, `placement-hygiene`) active throughout Stage 5.
- [Net naming variation across projects] → Recognize standard power/ground names (`GND`, `AGND`, `DGND`, `VCC`, `VDD*`, `VBUS`, `VIN`, `3V3`, `5V`) plus schematic power-symbol nets when schematic context is loaded, and standard differential suffixes (`_P`/`_N`, `+`/`-`, `DP`/`DM`).

## Migration Plan

Purely additive subcommand, capability tool, and optional `check --json` field (`pcbScore`). When `openspec/changes/add-pcb-score` is implemented and archived via `/opsx:archive`, `SPEC.md` §3 (`score pcb`) and §9 (`AC-25`) are updated alongside the implementation.

## Open Questions

- Should Stage 5 (`layout-draft`) require calling `score_pcb` once when copper or placement exists before writing `## Draft quality`, or keep it prompt-driven in milestone 1 and promote to a stage gate later? Proposal defaults to prompt-driven + measured reporting in milestone 1 so existing Stage 5 flows are not disrupted while telemetry stabilizes.
