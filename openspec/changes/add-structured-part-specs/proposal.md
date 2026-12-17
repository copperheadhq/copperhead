# add-structured-part-specs: Proposal

## Why

The supplier export (`export bom`) orders from a markdown table. Everything that makes a part orderable lives in free-text cells: an LCSC number may be `C25804 (basic)` or a link, a capacitor's voltage is somewhere in its Value cell or not stated at all, and nothing records a second source. #579 made the reader tolerant of the decoration, but a tolerant reader still cannot tell a complete order from an incomplete one: a 10uF capacitor with no voltage rating exports as cleanly as one with it. The parts manifest (`docs/parts.intent.json`, structured-part-selection) already holds each part as JSON; it does not yet hold the data an order needs.

## What Changes

- **Manifest version 2.** Each part is stated once in a `components` map: `category`, `manufacturer`, `mpn`, typed `specs`, `suppliers` (`{supplier, partNumber}`; the LCSC number lives here), `alternates` (`{manufacturer, mpn}`) and `singleSource` (why there is no second source). Each refdes entry names its component and keeps what belongs to its place on the board. `create` writes version 2. Version 1 manifests are read, validated and rendered exactly as before.
- **One category registry** (`src/kicad/parts/categories.ts`): each category's refdes prefixes and required/optional typed fields. Every rule iterates it; no category has its own code path.
- **One unit parser** (`src/kicad/parts/units.ts`): SI prefixes, RKM, fractions, tolerances; it never guesses (`10M` is no capacitance, `25` is no voltage).
- **Errors and gaps.** Wrong data is an error; missing required data is a gap. The stage-3 validator reports errors; the export refuses on errors always and on gaps unless `--allow-incomplete`.
- **The export reads the manifest** when there is one (BOM.md must be its render), BOM.md otherwise with a note. CSV formats do not change. `--json` carries each part's structured record (the "BOM.json" view, computed, never stored).
- **`copperhead parts import | check | render`.** Import turns BOM.md or a version 1 manifest into version 2, proving before it writes that every supplier export is unchanged; check lists errors and gaps; render re-renders BOM.md.
- **BOM.md render for version 2** adds Manufacturer, LCSC, Category, Specs and Alternates columns.
- Pre-existing bug fixed on the way: an escaped `\|` in a BOM.md cell split the cell and shifted every later column.

**Second pass (identity hardening, from part-identity research; design D8–D19):**

- **An exhaustive registry.** Every category gets the fields that identify it and that a substitute must satisfy (appendix of design.md), with a discriminator for conditional requirements (an electrolytic needs ripple current and lifetime, an MLCC needs a dielectric). New categories: thermistor, varistor, relay, optocoupler, buzzer, module. ICs and modules stay MPN-identified.
- **Ratings carry their test conditions.** `rdsOn: "45mΩ @ 4.5V"`, `isat: "3A @ 30%"`, `bValue: "3950K @ 25/50"`, `peakPower: "400W @ 10/1000us"`. A conditioned rating without its condition is an error. New field kinds `int`, `range`, `conditioned`.
- **Common fields** `tempRange`, `qualifications`, `msl`, `rohs`, `dnp`, `lifecycle`, a supplier's `packaging`, and a project-level `requirements` block every part must meet. Nothing KiCad already determines (mounting, a chip case the footprint name encodes, pad count) is required; it is read from the footprint, and a chip case stated anyway is cross-checked against it. A tantalum case with its height code, which the footprint does not fully determine, is stated and cross-checked.
- **One three-valued comparator** (`match | mismatch | unknown`) with per-field substitution rules from the registry. Alternates may state specs; a mismatch is an error. The web checker will reuse it.
- **Cross-entry and cross-file consistency.** One MPN is one component, and entries sharing it must have the same rating; one LCSC number on two components is an error; manufacturer names are canonicalized through an alias table; lookalike MPNs (`O`/`0`) warn; placeholder strings are errors. `check` compares the manifest with the schematic's DNP and in-BOM flags, its MPN/Manufacturer/LCSC fields and its pad counts.
- **Deterministic files.** A JSON Schema generated from the registry for editors; writers use a fixed key and refdes order; `--json` outputs carry the manifest's SHA-256.

**Third pass (after the #585 review; design D20–D22):** the `components` map; ratings and connector geometry read from the Value and the footprint name instead of typed twice; a transistor's `pinMap` compared with its symbol; import that leaves a manifest stage 3 can use; no order file from wrong data at stage 6; gap counts in `draft_bom`.

Not in scope: verifying any of this against a distributor (the web checker, a later change; add-part-research-tools); verification results live in `docs/parts.verification.json`, never in the manifest (add-part-verification D10). Also not in scope: `needs` and `source` (design, Deferred), lifecycle refresh, assembly variants, a CPL export.

## Capabilities

### New Capabilities

_None._

### Modified Capabilities

- `supplier-bom-export`: reads the manifest, gates on version 2 part data, `--allow-incomplete`, structured `--json`.
- `docs-memory`: manifest version 2, the category registry and unit rules, conditioned ratings, the comparator, cross-entry consistency, manifest/schematic agreement, the JSON Schema, the version 2 render, the stage-3 validator's part-data errors.
- `cli-surface`: `export bom --allow-incomplete`; the `parts` command group (`import`, `check`, `render`, `schema`).

## Impact

- **Code**: new `src/kicad/parts/{units,categories,data,rows,import,compare,manufacturers,schema}.ts`, `src/commands/parts.ts`, `schemas/parts-intent.v2.schema.json`; `src/kicad/sexp.ts` (`listSymbols` reads `dnp`, `in_bom`, `on_board` and fields), `src/memory/drift.ts`; `manifest.ts`, `render.ts`, `validate.ts`, `bom-export.ts`, `commands/export.ts`, `cli.ts`, `memory/bom-table.ts`.
- **Specs**: SPEC.md AC-19.10 revised, AC-19.16–AC-19.21 added (first pass), AC-19.22–AC-19.28 added (second pass), AC-19.29 added (third pass), §3 CLI surface. AC-19.15 is left to #474. This change supersedes "BOM.md is the sole input" (add-supplier-bom-export) and "The supplier export reads the rendered BOM as parts only" (structured-part-selection) for a repo with a manifest, and revises AC-19.4, AC-19.7 and AC-19.10.
- **Order**: #579 lands first (D16 uses its `isPlaceholderCell`). #474 stores a crystal's load as `crystal.loadPf`; the registry's `loadCapacitance` is the same value and is its one home, so #474 should read it from there in a version 2 manifest.
- **Unchanged contracts**: `check` and `export` stay LLM-free and network-free; KiCad files are untouched; no new dependency; version 1 manifests and BOM.md-only repos export byte-identically.
