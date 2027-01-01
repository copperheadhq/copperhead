# add-structured-part-specs: Tasks

Status (2026-12-17): all groups are implemented on `feat/parts-manifest-v2` (#641) with their tests, except the diagrams (10.10). Group 11 closes the gaps a full audit of #641 against this plan found on 2026-12-17. Where group 10 and an earlier task differ, group 10 wins. The stage-3 prompt (9.2, 10.7) is covered by text tests only and has not been run against a live model.

## 1. Data model

- [x] 1.1 `units.ts`: `parseQuantity`, `parsePercent`, `parsePpm`, `sameQuantity`; per-unit prefixes, RKM, fractions, unit-omission rule; verify with `test/parts-units.test.ts` (tables, refusals, 5000-string fuzz)
- [x] 1.2 `categories.ts`: the registry, inference, prefix fit, `parseField`; verify with `test/parts-categories.test.ts` looping every category and field
- [x] 1.3 `manifest.ts`: version 2 keys, type-only shape checks, version 1 untouched; verify in `test/parts-v2-manifest.test.ts`
- [x] 1.4 `data.ts`: `checkPartData` errors and gaps; the stage-3 validator adds the errors (`test/parts-manifest.test.ts`)

## 2. Render and export

- [x] 2.1 `render.ts`: version 2 columns; version 1 byte-identical
- [x] 2.2 `rows.ts`: manifest → export rows, equal to reading the render for every supplier and mode
- [x] 2.3 `commands/export.ts`: manifest source, BOM.md fallback with note, invalid-manifest refusal, error/gap gate, `--allow-incomplete`, structured `--json`; `emitCreateJlcpcbBom` never throws; verify in `test/parts-v2-export.test.ts`
- [x] 2.4 `bom-table.ts`: an escaped `\|` stays in its cell (`test/bom-table.test.ts`); open PR #464 fixes the same bug in the same file, so whichever lands second drops its copy

## 3. Commands

- [x] 3.1 `import.ts` + `parts import`: refdes expansion, spec reading without guessing, CSV self-check, backups, `--dry-run`, `--force`; verify in `test/parts-import.test.ts`
- [x] 3.2 `parts check`, `parts render`; CLI exit codes end to end in `test/parts-cli.test.ts`

## 4. Spec and docs

- [x] 4.1 SPEC.md: §3 CLI surface, AC-19.10, AC-19.16–AC-19.21
- [x] 4.2 README export section (and the stale "drift reads by position" note); docs site CLI reference
- [x] 4.3 `openspec validate add-structured-part-specs` (valid; advisory long-requirement warnings only)

## 5. Registry and field kinds (second pass, design D3, D4, D9, D10)

- [x] 5.1 `units.ts`: `int`, `range` (closed only; `..`, `~`, `to`, `℃`, Unicode minus) and `conditioned` (`value @ cond, cond`; per-slot kinds: quantity, percent, `T1/T2` pair, waveform enum); refusal messages give the exact rewrite; extend the unit-string table and the fuzz in `test/parts-units.test.ts`
- [x] 5.2 `categories.ts`: the appendix registry (new categories thermistor, varistor, relay, optocoupler, buzzer, module; discriminators; `when` and `oneOf`; per-field substitution rule); `RV` and `X` infer nothing; new discriminators resistor `type` and led `color`; the transistor field is `pinMap` (not `pinout`, which the datasheet pinout check uses for its own record) (an enum, replacing the first pass's free-text color); `test/parts-categories.test.ts` loops every category × discriminator value × field, and fails when a `when` value is not a legal value of its category's discriminator, when a category with a `when` names no discriminator, or when a discriminator is not required
- [x] 5.3 `manifest.ts`: shape checks for `tempRange`, `qualifications`, `msl`, `rohs`, `dnp`, `lifecycle`, supplier `packaging`, alternate `specs`/`tempRange`/`qualifications`, top-level `requirements` and `$schema`; version 1 untouched (`test/parts-v2-manifest.test.ts`)

## 6. Consistency rules (D11–D16)

- [x] 6.1 `compare.ts`: pure three-valued comparator over registry rules (eq, atLeast, atMost, contains, enumEq, substitutes allowlist; conditions must be equal; missing gives unknown); table-driven matrix per rule in `test/parts-compare.test.ts`, including "unknown never counts as match"
- [x] 6.2 `manufacturers.ts`: alias and acquisition table, canonical key, output keeps the written name; `mpnKey` (NFKC, no internal whitespace, uppercase, no lookalike folding) and the lookalike warning
- [x] 6.3 `data.ts`: conditioned-without-condition and placeholder errors; discriminator gaps; `requirements` gate; alternate comparison errors; same-maker alternate does not close the gap; cross-entry agreement and one-LCSC-two-MPN errors; lifecycle error/warning; warnings tier in `PartDataReport`; verify in `test/parts-manifest.test.ts` and a new `test/parts-consistency.test.ts`
- [x] 6.4 `import.ts`: never writes a conditioned field bare (lists it instead); reads `tempRange` from a column when one field can hold it; import self-check still proves CSVs unchanged

## 7. Schematic agreement (D18)

- [x] 7.1 `sexp.ts`: `listSymbols` returns `dnp`, `inBom`, `onBoard` and the symbol's property fields; read-only; fixture with each flag
- [x] 7.2 `drift.ts`: DNP, in-BOM, MPN/Manufacturer/LCSC field (with aliases), pins against pads through `checkPinsAgainstPads` (a DFN with an exposed pad is not drift), and stated `specs.case` against the footprint case (chip passives and tantalum) comparisons for version 2 manifests; absent symbol fields are not drift; verify in `test/drift.test.ts`

## 8. Export, schema and determinism (D8, D17, D19)

- [x] 8.1 `rows.ts`/`bom-export.ts`: `dnp` entries carry data but order nothing; quantity only from fitted refdes; `--json` lines with refdes, alternates' per-field comparisons, `manifestSha256`; golden CSVs unchanged for every existing fixture
- [x] 8.2 `schema.ts` + `schemas/parts-intent.v2.schema.json`: generated from the registry; `parts schema` prints it; test fails when the committed file differs from the generated one
- [x] 8.3 Writers use the fixed key order and natural refdes order; RFC 8785 canonical hash (no new dependency); test that reordered keys and whitespace keep the hash

## 9. Spec, prompts and docs

- [x] 9.1 SPEC.md: AC-19.22 (field kinds, conditioned ratings), AC-19.23 (discriminators and the registry appendix), AC-19.24 (requirements block), AC-19.25 (comparator, alternates), AC-19.26 (cross-entry agreement, MPN keys, manufacturers), AC-19.27 (schematic agreement), AC-19.28 (schema, determinism, hash); revise AC-19.16–AC-19.19 for the new keys and categories
- [x] 9.2 Stage-3 `draft_bom` prompt and tool description: the conditioned form, discriminators and `requirements`, so the agent writes complete entries the first time
- [x] 9.3 README and docs site: the manifest field reference generated from the registry; `parts schema`
- [x] 9.4 `openspec validate add-structured-part-specs`; `npm test`, typecheck, lint

## 10. One component per part, and the #585 review (third pass, design D20–D22)

- [x] 10.1 `manifest.ts`, `resolve.ts`: the `components` map and an entry's `component`; `parseManifest()` joins the component, and the part data check reads the D21 fields; every reader uses the joined part; unknown component, part data on an entry and a repeated MPN key are errors, no `component` is a gap, an unused component is a warning; version 1 byte-identical (`test/parts-v2-manifest.test.ts`)
- [x] 10.2 `data.ts`: D12 reduced to repeated components, one LCSC number on two components, the shared rating, footprints (warning) and alternates; findings name the component id and its refdes (`test/parts-consistency.test.ts`)
- [x] 10.3 Registry rows: `gender` optional, `holdCurrent` and conditioned `tripCurrent`, conditioned `vgsTh`, comparison rules for LED `forwardVoltage` and `viewingAngle`, shaped `size` and `pinMap`; connector geometry from footprint names
- [x] 10.4 `import.ts`: components by MPN key with generated ids; `libId` from the schematic; `rationale`, `group` and Substitutions carried; `noPart` on a pad test point; `validatePartsManifest` findings printed; tests: `10k`/`10K` on one MPN imports, one MPN with two LCSC numbers stops, `TP1` has no gap, a missing `group` is listed
- [x] 10.5 `render.ts`, `format.ts`, `schema.ts`: join for the render, no hash in the BOM.md header, component order, regenerated schema; the render still reads back as the same order
- [x] 10.6 `agree.ts`: `pinMap` against the symbol's pins; `pads not checked` when a footprint library is missing
- [x] 10.7 `draft_bom`: gap counts per kind in `notes:`; description without the registry list, held under 3,000 characters by a test; stage-3 prompt writes `components`
- [x] 10.8 Stage 6: no `jlcpcb-bom.csv` on a part-data error, an earlier one removed, the errors printed, the stage not failed
- [x] 10.9 SPEC.md: AC-19.15–AC-19.27 as written in #641 renumbered to AC-19.16–AC-19.28, AC-19.29 (`components` and values read from the design), supersede notes; README and docs site
- [ ] 10.10 The three diagrams redrawn for `components`

## 11. Plan and implementation agree (audit, 2026-12-17)

- [x] 11.1 Stage 6 (D7): an existing manifest that does not parse writes no `jlcpcb-bom.csv`, removes an earlier one, prints why and does not fail the stage; the message names the configured docs directory (`test/parts-v2-export.test.ts`, `test/parts-stage6.test.ts`)
- [x] 11.2 Requirements (D11, D18): a `dnp` entry is not asked for `tempRange`, qualifications or `rohs`, nor named in the AEC warning; the warning's advice names graded values the validator accepts (`test/parts-consistency.test.ts`, `test/parts-datasheet.test.ts`)
- [x] 11.3 Placeholders (D16) in every version 2 string field of entries and components, one error per field (`test/parts-consistency.test.ts`)
- [x] 11.4 Import (D6): a version 1 upgrade reads a missing `libId` from the schematic; the fill-in of a maker or LCSC number within one MPN is a named, allowed difference; tests for one MPN with two LCSC numbers, a version 1 test point, a warning-only `parts check` and `--allow-incomplete` on a complete manifest (`test/parts-import.test.ts`, `test/parts-cli.test.ts`)
- [x] 11.5 D12: entries of one component that write one rating two ways are a warning (two JLCPCB lines); D13's safety-class allowlist stated as implemented (Y1 for X1, X2, Y2; X1 or Y2 for X2)
- [x] 11.6 D4 RKM with a leading letter (`R47`, `R047`, `n47`), a bare unit letter (`V5`) still refused; D14 `Dialog` alias; D18 a symbol field `~` is absent, not drift; D19 nested objects in fixed key order, `parts render` writes only BOM.md; `parts schema | head` exits quietly (`test/parts-units.test.ts`, `test/parts-makers.test.ts`, `test/drift.test.ts`, `test/parts-format.test.ts`)
- [x] 11.7 SPEC.md AC-19.20, AC-19.21, AC-19.24, AC-19.26, AC-19.28 match the above; `openspec validate`; full suite green apart from the KiCad-library tests that fail the same way on `main`

## 12. Fixes from the pr-review pass on #641 (2026-12-18)

- [x] 12.1 D4: a Value with a comma between digits gives no reading, and is an error on a part with a primary rating; a range may use an en dash (`test/parts-review.test.ts`)
- [x] 12.2 D16: an empty or placeholder `value` is a gap with advice that can be followed, and a `noPart` entry's `value` is not checked; a BOM.md with such cells imports and exports as before with `--allow-incomplete` (`test/parts-review.test.ts`, `test/parts-consistency.test.ts`)
- [x] 12.3 D6: `parts import` marks a component `verified` only when it names an MPN or LCSC number; groups rows in separate MPN, LCSC and refdes key spaces, with a suffix on a taken id; writes both files or neither and names the backups on failure; `.copperhead/backups/` carries a `.gitignore` and the scaffolded `.copperhead/README.md` describes it (`test/parts-review.test.ts`, `test/parts-import.test.ts`)
- [x] 12.4 A version 2 render's UNVERIFIED flag is read only from the MPN and LCSC cells (`test/parts-review.test.ts`)
- [x] 12.5 The EPIPE exit is installed only for `parts schema`, so a command that reports a verdict keeps failing when its output is cut (`test/parts-cli.test.ts`)
- [x] 12.6 Tests for branches no test reached: the import's maker and LCSC fill-in, an empty `component` id, `components` that is not an object, stage 6 with neither a manifest nor a BOM.md (`test/parts-review.test.ts`, `test/parts-stage6.test.ts`)
- [x] 12.7 stdout and stderr write blocking when they are pipes, so `--json` output larger than the pipe buffer is not cut off by the exit that follows it; a reader that stops early still fails a command that reports a verdict (`test/parts-cli.test.ts`)

## 13. Fixes from the pre-merge review of #641 (2026-12-22)

- [x] 13.1 D4, D6: `parts import` reads no spec from a Value with a comma between digits (`4,7uF 6,3V` no longer records `voltage: "3V"`), and says why in a note (`test/parts-merge-review.test.ts`)
- [x] 13.2 D21: a thermistor's B-value in its Value cell (`NTC 3950K`: four or more digits and a capital K) is never read as its resistance, in `parts check` or in `parts import` (`test/parts-merge-review.test.ts`)
- [x] 13.3 D1: a version 2 manifest compares refs case-insensitively, so `R1` and `r1` are a duplicate refdes; a version 1 manifest keeps its exact comparison, so its exports do not change (`test/parts-merge-review.test.ts`)
- [x] 13.4 Pipe writes block for every command but `copperhead mcp`, a long-lived server that a host which stops reading its stderr log would otherwise freeze (`src/util/pipes.ts`, `test/parts-merge-review.test.ts`)

## 14. Fixes from the third review pass on #641 (2026-12-25)

- [x] 14.1 D4: a comma beside a chip size (`0402,100nF`, `0603,10k`, `0R01,2512`) is a separator, not a decimal comma, so the row imports, checks and exports; `4,7k`, `0,1uF` and `0402,4,7uF` stay errors (`test/parts-merge-review.test.ts`)
- [x] 14.2 D21: a thermistor's B-value is dropped from its Value whatever joins it to the resistance (`10K/3950K`), and import no longer asks whether the `10K` of `10K 3950` is a B-value (`test/parts-merge-review.test.ts`)
- [x] 14.3 D6: a test covers an import whose rollback also fails: the error names the file that holds the new version and its backup (`test/parts-import-write.test.ts`); an unreachable fallback in the import's self-check is removed
