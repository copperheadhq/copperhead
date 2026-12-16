# add-pcb-score: Proposal

## Why

Copperhead already scores schematic layout quality deterministically with `copperhead score schematic` (`src/kicad/score.ts`, `src/kicad/legibility.ts`), turning qualitative schematic layout conventions into concrete findings and a reproducible 0–100 composite score without calling an LLM or `kicad-cli`.

No equivalent verification exists for `.kicad_pcb` boards:

- **Stage 5 layout rules are prompt-only:** `src/commands/create.ts` instructs the `layout-draft` stage (`Rules: connectors on edges, decoupling at IC pins, ESD at connectors, keepouts honored`), yet none of those placement rules are measured mechanically, and `LAYOUT.md`'s `## Draft quality` section relies on prose rather than measured board metrics.
- **KiCad DRC misses electrical and physical health defects:** As documented in `docs/src/content/docs/reference/routing-survey.md` and `SPEC.md` §2.5, a DRC-clean board can still place decoupling capacitors too far from IC power pins, choke a power rail through a narrow trace segment or single via, or leave differential pairs heavily skewed.
- **The CLI scaffold is ready for it:** `src/cli.ts` groups `score` by artifact noun (`score schematic` today, leaving room for `score pcb`), and `src/pcb-ir/import-kicad.ts` (`importKicadBoard`) already compiles `.kicad_pcb` components, pads, traces, vias, zones, and board edges into structured RFC 11 layout records without mutating or serializing s-expressions.

## What Changes

- **New deterministic analyzer and scorer (`src/kicad/pcb-score.ts`)**: consumes `importKicadBoard` (`src/pcb-ir/import-kicad.ts`), `geometry.ts`, schematic `pinNets` / `docs/BOM.md` (when available), and `.copperhead/constraints.json` to emit structured PCB findings, per-metric breakdown, and a weighted 0–100 composite score across four core families:
  1. `decoupling-distance`: pad-to-IC-power-pin distance and via-transition count for decoupling capacitors sharing a power net and `GND`.
  2. `ampacity-neckdown`: minimum routed segment width and via-count bottlenecks across power nets and `.copperhead/constraints.json` `track-width` (`min` mm, `nets`) layout constraints (deferring new current-budget constraint schemas to a follow-up change).
  3. `diff-pair-skew`: routed track length delta and via-count asymmetry between complementary differential net pairs (`*_P`/`*_N`, `DP`/`DM`, `TX+`/`TX-`).
  4. `placement-hygiene`: connector distance to the `Edge.Cuts` outline boundary and crystal proximity to MCU oscillator pins.
- **CLI subcommand `copperhead score pcb`**: added alongside `copperhead score schematic` under `score` in `src/cli.ts`, supporting `--file <board.kicad_pcb>` (repo-less scoring) and `--json`, exiting `0` cleanly regardless of composite (advisory parity with `score schematic`, `AC-16.26`).
- **Agent tool `score_pcb`**: registered in `src/capabilities/index.ts` as a read-only diagnostic tool (`gate: () => true`), callable in `do` and `create` Stage 5 (`layout-draft`) to ground placement fixes and `## Draft quality` notes in measured board metrics.
- **Advisory `check --json` telemetry**: adds an optional non-gating `pcbScore` block when a board is configured, without changing `check` exit codes or requiring extra `kicad-cli` calls.

## Capabilities

### New Capabilities

- `pcb-score`: deterministic `.kicad_pcb` placement, power-integrity, and differential-pair health analysis (`decoupling-distance`, `ampacity-neckdown`, `diff-pair-skew`, `placement-hygiene`), weighted 0–100 composite scoring, and severity caps.

### Modified Capabilities

- `cli-surface`: `score` command group gains `copperhead score pcb [--file <path>] [--json]`; `check --json` surfaces advisory `pcbScore` without affecting exit codes.
- `agent-core`: capability catalog adds the read-only `score_pcb` diagnostic tool; Stage 5 (`layout-draft`) prompts reference `score_pcb` findings for `## Draft quality`.

## Impact

- **Code**: new `src/kicad/pcb-score.ts`; small additive `allowMissingOutline?: boolean` option in `src/pcb-ir/import-kicad.ts` (`importKicadBoard`, default `false` unchanged); `src/cli.ts` (`score pcb` subcommand); `src/capabilities/handlers.ts` and `src/capabilities/index.ts` (`score_pcb` schema/handler/viewHint); `src/commands/check.ts` (advisory `pcbScore`); `src/commands/create.ts` (`layout-draft` prompt).
- **Docs & Specs**: new reference doc page / CLI doc update alongside `docs/src/content/docs/reference/schematic-legibility.md`; on archive, `openspec/specs/SPEC.md` gains `AC-25` and the `score pcb` entry in §3.
- **Tests**: new `test/pcb-score.test.ts` covering offline unit fixtures (distant decoupling cap, power trace neck-down, skewed diff pair, connector edge placement, network guard, `--file` repo-less execution) plus `score_pcb` conformance checks.
- **Dependencies**: none new (reuses `src/pcb-ir/`, `src/kicad/sexp.ts`, and `src/memory/constraints.ts`).
- **Unchanged contracts**: `check`/`verify` remains deterministic, LLM-free, and network-free; `score pcb` never requires `kicad-cli`, never writes `.kicad_pcb`, and never changes gating DRC behavior.
