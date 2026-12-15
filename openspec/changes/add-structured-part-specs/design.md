# add-structured-part-specs: Design

## Context

See proposal.md. The manifest is already the stage-3 artifact and BOM.md its render (structured-part-selection D1, D2). This change adds order data to the manifest and makes the export read it. Both SPEC §1.3 invariants hold: nothing here touches a KiCad file, and `check`/`export` stay LLM-free and network-free.

The first implementation pass (tasks groups 1–4, written on a branch, not yet merged) implements D1–D7 with a thin registry: two to four fields per category, nothing required for an IC or a connector, no conditional fields, no substitution rules and no check against the schematic's DNP flags. Research on part identity (distributor parametric attributes, manufacturer ordering codes, CM BOM guidelines, IPC-2581, IEC 61360/ECLASS, CycloneDX, Nexar's spec model, KiCad's symbol flags) showed where that pass would still let a wrong order through. D8–D19 close those holes. Version 2 has not been released, so its shape may still change without a migration.

## Goals / Non-Goals

**Goals:** a manifest entry identifies exactly one orderable part; every rating that only means something under a test condition carries the condition; a stated alternate is checked against the part by deterministic rules; the manifest cannot disagree with the schematic about which parts exist, which are fitted and what they are; every reader computes the same thing from the same bytes.

**Non-goals:** looking anything up on the web (the web checker, a later change, reuses the comparator of D13); lifecycle refresh; assembly variants; a CPL/placement export and its rotation offsets; storing derived data (quantity, line grouping, package geometry, pad count).

## Diagrams

- [Workflow](diagrams/workflow.png): the plain-language steps, from creating the BOM JSON through the checks to the supplier CSV.
- [Component architecture](diagrams/architecture.png): inputs, readers, checks, the gate that decides what may be written, outputs, and a contract (reads, behaviour, writes, refusals) for every command.
- [Data model](diagrams/data-model.png): every field of `docs/parts.intent.json` version 2 with its type, whether it is required, and its rule; the category registry; value kinds; finding tiers.

The diagrams summarize the decisions below; where they differ, this document wins.

## Decisions

**D1. Version 2 is opt-in; version 1 is untouched.** `parseManifest` keeps the declared version. A version 1 manifest ignores the new keys, is validated by the same rules as before and renders byte-identically, so no existing repo gains drift or a failing gate. Mapping version 1 to 2 on read (the plan's first idea) would have made every existing manifest fail the completeness gate on upgrade of copperhead alone.

**D2. Shape, errors, gaps: three tiers.** `parseManifest` checks JSON types only, so a semantically wrong manifest still loads and every reader sees it. `checkPartData` splits semantics into *errors* (the data says something false, unreadable or incomparable) and *gaps* (the data is missing). The stage-3 validator blocks on errors only: a create run should not stall on alternates nobody has researched. The export blocks on both; `--allow-incomplete` downgrades gaps, never errors, since exporting a wrong order with a warning is worse than refusing. *Warnings* are a fourth, non-blocking tier for facts that are suspicious but can be right (D15 lookalikes, a non-obsolete lifecycle concern).

**D3. The registry is data.** `REGISTRY[category] = {infer, discriminator?, required, oneOf?, when, optional, primary}` (`oneOf`: at least one of a set, such as a relay's AC or DC contact rating); each field has a kind (D4) and a substitution rule (D13). Validation, import, render, the comparator, the JSON Schema (D17) and the tests loop over it. A prefix shared by two categories (`D`, `L`, `FB`, `F`, `Y`, `X`, `RV`) infers only when one meaning is certain; `X` and `RV` infer nothing. `other` fits any prefix so the registry is never a dead end. The full table is the appendix; adding a field is a table row, never a code path.

**D4. Units never guess; field kinds.** Each unit has the prefixes its ratings use; anything else is refused with how to write it (`10uV` is a case slip, `10MF` is mega-or-micro). A unit may be omitted only where nothing else is meant: a resistance, or a capacitance/inductance with its prefix. RKM obeys the same rule (`4K7` is never 4.7 kV). Values are held in base units rounded to 12 significant digits and are never written back to the file. Field kinds:

- `quantity(unit)`, `percent`, `ppm`, `enum(values, aliases)`, `text` (as before);
- `int` (positions, rows, element count, channels);
- `range(unit)`: `-40°C..125°C`, also `~`, `to`, `℃`, Unicode minus; `1.8V..3.6V`; an open side is refused (`..125°C` says nothing about the cold end);
- `conditioned(unit, conditions)`: a rating with its test condition, `"45mΩ @ 4.5V"`, `"1.2A @ 100kHz, 105°C"`, `"3A @ 30%"`, `"3950K @ 25/50"`, `"400W @ 10/1000us"`, `"600Ω @ 100MHz"`. Each condition slot has its own kind (a quantity, a percent, a `T1/T2` temperature pair, a waveform enum). A conditioned field written without its condition is an **error**, not a gap: `Rds(on) 45mΩ` without the gate voltage cannot be compared with anything, and a reader would assume it can.

**D5. `singleSource` instead of a fake alternate.** Requiring an alternate for every part would force invented ones on a module or a custom part. `singleSource` with a reason satisfies the gate and says why; it beside alternates is an error. An alternate from the same canonical manufacturer (D14) does not satisfy the gap: it is another series, not a second source, and the gap says so.

**D6. Import proves it changes no order.** `parts import` builds the candidate, then computes every supplier CSV, with and without unverified rows, from the candidate and from the source; any difference aborts with nothing written. Grouped refdes rows are the one allowed difference (split one per refdes, same order lines). A token goes into a spec field only when exactly one typed field reads it; disagreements between a column and the Value cell leave the field empty and are listed. A token that would need a condition the cell does not give (`45mΩ` for a MOSFET) is listed, never written bare. Files replaced go to `.copperhead/backups/<time>/`.

**D7. The export keeps a BOM.md path.** A repo without a manifest exports from BOM.md as before, with a note naming `parts import`; requiring a manifest (the plan's first idea) would break every repo built before structured-part-selection. An existing manifest that does not parse refuses the export: it never falls back silently. `create` stage 6 writes the JLCPCB file from the manifest when it parses and never fails the stage.

**D8. One entry per refdes; lines are derived.** IPC-2581 and JLCPCB both model a BOM *line* with a list of designators, and quantity on the line. The manifest keeps one entry per refdes (structured-part-selection's shape, which the agent edits one part at a time) and *derives* lines by grouping. Quantity is never stored, so it can never disagree with the designators. The price of per-refdes entries is that two entries can describe one part differently; D12 makes that an error.

**D9. Conditional requirements through a discriminator.** One capacitor rule set cannot fit an MLCC and an electrolytic: ripple current is required of one and meaningless for the other. A category may name a discriminator field (capacitor `technology`, led `color`, and `type` for resistor, inductor, diode, transistor, fuse, switch, thermistor, crystal and oscillator); `when: [{if: {technology: [aluminum, polymer]}, require: [...]}]` adds required fields per value. A `when` condition is set membership only, so every value it names must be a legal value of that category's discriminator, and "every value but one" is written as the list of the others (led: `[red, orange, amber, yellow, green, blue, ir, uv]`, not `≠ white`). A category with a `when` must name a discriminator, and the discriminator is a required field of that category. A field a rule does not require for this part is optional, never "not applicable" by omission of a check: an optional field that is present is still parsed and still compared. No discriminator value has a code path of its own.

**D10. Common identity fields, and what is never stored.** Top-level, every version 2 entry may carry: `tempRange` (range °C), `qualifications` (set of `AEC-Q100-G0…G3`, `AEC-Q101`, `AEC-Q200-G0…G4`, `UL`, `ENEC`, `VDE`, `CQC`), `msl` (`1`, `2`, `2a`, `3`, `4`, `5`, `5a`, `6`), `rohs` (bool), `dnp` (bool), `lifecycle` (`{status: active|nrnd|ltb|obsolete, asOf, source}`). Anything KiCad already determines is checked against KiCad and never stored: mounting (the footprint's `smd`/`through_hole` attribute), a chip case the footprint name encodes (`C_0603_1608Metric`), pad count (the footprint). The manifest states only what the design files cannot. A case the footprint does not determine is stated: a tantalum or polymer capacitor's EIA metric case with its height code (`3528-21`), which the registry requires for `[tantalum]`. KiCad's tantalum footprints name a height (`CP_EIA-3528-21_Kemet-B`, `CP_EIA-3528-12_Kemet-T`), but parts of one EIA size and different heights share a land pattern, so a lower part on the taller footprint is a valid design and the footprint's height is not proof of the part's. D18 therefore cross-checks the EIA size (`3528`) against the footprint and never the height.

**D11. Project requirements are a gate on every part.** An optional top-level `requirements` (`{tempRange, qualifications, rohs}`) states what the board needs. When present, every orderable part must state a `tempRange` that contains it (missing is a gap, narrower is an error), qualifications that include each required one, and `rohs: true` when required. This turns "is this part good enough for this product" from a per-part judgement into one deterministic rule.

**D12. Entries for one part must agree.** Entries whose MPNs are equal under `mpnKey` (D15) are one part: they must agree on canonical manufacturer, category, footprint, every parsed spec, `tempRange`, `qualifications`, supplier numbers and alternates, or it is an error naming both refdes and the field. Only what both state can disagree: a field one of them leaves out is missing data, which the gap rules judge, not a conflict. Two entries with one LCSC number and different MPNs are an error (JLCPCB places by the LCSC number and ignores the MPN, so the order would silently be one of them; #535 warned about this in BOM.md, the manifest refuses it). Two entries with the same value and category but different MPNs are fine. Two entries with one MPN key and different canonical manufacturers (a `2N7002` from Nexperia and from onsemi) are an error on purpose: the export groups order lines by MPN key (and LCSC number), so this error is what stops two makers' parts being merged into one line. If it is ever relaxed, the line grouping key must become canonical manufacturer plus MPN key in the same change.

**D13. One comparator, three-valued.** `compare(fieldSpec, original, substitute) → match | mismatch | unknown`, pure, rules from the registry only:

- `eq` (resistance, capacitance, frequency, load capacitance, positions, pitch); `atLeast` (voltage, power, current ratings, Vds, Ic, lifetime, breaking capacity); `atMost` (tolerance, ESR, DCR, Rds(on), Vgs(th), leakage); `contains` (ranges, qualification sets); `enumEq`; `substitutes` (an explicit allowlist per enum value: C0G may replace any class 2 dielectric, X7R may replace X5R but not the reverse; shielded may replace unshielded; Y-class may replace X-class, never the reverse; bipolar may replace polar).
- A conditioned field compares only when every condition is equal; different conditions give `unknown`, never `mismatch` and never `match` (an Isat at 10 % drop and one at 30 % are different measurements).
- A value missing on either side gives `unknown`.

Offline, the comparator checks stated alternates: an alternate may carry its own `specs`, `tempRange` and `qualifications`, and any `mismatch` is an error ("alternate X: voltage 16V is less than 25V"). `unknown` is reported in `--json` and never counted as a pass. The web checker (later change) feeds supplier facts into the same function.

**D14. Manufacturer names are canonicalized, never rejected.** A table maps aliases and acquired brands to one canonical name (TI/Texas Instruments/National Semiconductor; Analog Devices/ADI/Linear Technology/Maxim Integrated; onsemi/ON Semiconductor/Fairchild; Microchip/Atmel/Micrel/Microsemi; Infineon/International Rectifier/Cypress; Nexperia/NXP standard products are *not* merged; Diodes/Zetex/Pericom; Renesas/Intersil/IDT/Dialog; Yageo/YAGEO Corp; Murata/Murata Electronics). An alternate with the part's own MPN is the part itself only when the canonical maker is also the same: a `2N7002` from onsemi is a true second source for one from Nexperia. Comparisons (D5, D12) use the canonical key; output keeps the name as written. An unknown manufacturer is kept verbatim and is not a finding: blocking on an incomplete alias table would teach people to misspell into it.

**D15. MPN keys and lookalikes.** `mpnKey` = NFKC, trim, remove internal whitespace, uppercase. It never folds `O`/`0`, `I`/`1` or strips a packaging suffix: both are legal and distinct in real MPNs (TI's `R` is packaging in `TPS2829DBVR` and pinout in `TPD4E001R`), so no generic rule is safe. Two different keys in one manifest that become equal when `O→0`, `I→1`, `L→1` are folded are a *warning* naming both refdes. Packaging is a separate optional `packaging` (`cut_tape`, `reel`, `tray`, `tube`, `bulk`) on a supplier entry, never inferred from the MPN.

**D16. A placeholder is not data.** `TBD`, `?`, `N/A`, `-`, `unknown` and the other `isPlaceholderCell` sentinels in any version 2 string field (mpn, manufacturer, a spec, a supplier number) are errors naming the field: missing data is an absent key (a gap), never a string that looks like a value. This closes the #535 class at the source instead of at the reader.

**D17. JSON Schema for editors, generated from the registry.** `schemas/parts-intent.v2.schema.json` (draft 2020-12) is generated from the registry and shipped in the package; a test fails when the committed file differs from the generated one. The manifest may name it in `$schema`, which is a known key. It gives editors and agents live errors on unknown keys and per-category spec keys (`if`/`then` on `category`); it cannot express cross-entry rules (D12) or units, so the code validator stays authoritative. No JSON Schema validator is added as a dependency.

**D18. The manifest agrees with the schematic.** `check` (drift) already compares refdes set, value and footprint. It additionally compares, per refdes:

- `dnp` with the symbol's `(dnp yes)`; a symbol with `(in_bom no)` must have no orderable entry (a `noPart` entry, or none), and an entry for it is drift;
- the symbol's `MPN`, `Manufacturer` and `LCSC` fields (case-insensitive name, aliases `manf#`, `MFR`, `LCSC Part #`, `JLCPCB Part #`) with the manifest when the symbol has them; an absent field is fine. The manifest is the truth: a difference is drift naming both, never merged;
- the footprint's pads with the symbol's pins, through the existing `checkPinsAgainstPads` (`src/kicad/parts/pads.ts`) that stage 3 uses when it drafts, with its exemptions: pins are matched by number, not counted, and mechanical, shield, heatsink and exposed pads (a DFN-8-1EP's pad 9) are exempt; its findings are drift, its library-pairing notes are warnings. A raw count would flag those correct designs and miss two equal-sized sets with different numbers;
- a passive's case from the footprint name with a stated `specs.case` when both exist (`0603` read as imperial, cross-checked against the footprint's `1608Metric`; the metric/imperial `0603` collision is resolved by the footprint, never by the bare code).

`listSymbols` gains `dnp`, `inBom`, `onBoard` and the symbol's fields; parsing stays read-only (SPEC §1.3).

**D19. Deterministic output and a content hash.** Every writer (`parts import`, `parts render`, `draft_bom`) writes the manifest with a fixed key order (identity first: `ref`, `category`, `manufacturer`, `mpn`, then the rest in registry order) and entries in natural refdes order (`R2` before `R10`); hand-written order is accepted, not a finding. `export --json` and `parts check --json` carry `manifestSha256`, the SHA-256 of the RFC 8785 canonical form, and the version 2 BOM.md render names it in its generated-file comment, so any output can be traced to the manifest bytes it came from.

## Risks / Trade-offs

- **More required fields mean more gaps on existing designs.** Required fields are the ones without which a substitute or an order is unsafe (research "Req"); everything else is optional or `when`-required. `--allow-incomplete` and `singleSource` remain the escape hatches, and gaps never block stage 3.
- **Conditioned values are heavier to type.** The import and the agent prompt show the form; an unconditioned value is an error with the exact rewrite (`write it as "45mΩ @ 4.5V"`). Fewer comparisons pass, by design: `unknown` is honest.
- **The manufacturer table will be incomplete.** Unknown names pass through verbatim (D14); only comparisons suffer, and the miss is visible in `--json`.
- **Distributors state some fields inconsistently** (inductor tolerance, Isat drop %, ripple frequency, B-value pair, DigiKey's `-`). The comparator answers `unknown` for missing or differently-conditioned data; the web checker must too.
- **Schematic field sync can surface old drift** in repos whose symbols carry stale MPN fields. Only fields that exist are compared; the message names which side to edit.
- **JSON Schema and code can drift.** The schema is generated from the registry and checked by test, so the only drift possible is a rule the schema cannot express.

## Appendix: registry (version 2)

Rules: `=` eq, `≥` atLeast, `≤` atMost, `⊇` contains, `enum` enumEq, `sub` substitutes allowlist, `@` conditioned. Discriminator values in brackets. Every orderable entry also needs `mpn`, `manufacturer`, `footprint` (unless `offBoard`), a supplier, and an alternate or `singleSource`.

| category (infer) | required | required when | optional |
|---|---|---|---|
| resistor (R, RN) | type enum [general, array, current-sense], resistance =, tolerance ≤, power ≥, composition sub [thick, thin, metal-film, metal-foil, wirewound, metal-element, carbon] | [array] circuit enum (isolated, bussed, divider), elements =; [current-sense] terminals =, tempco ≤ | tempco ≤, voltage ≥, features ⊇ (anti-sulfur, pulse, non-inductive) |
| capacitor (C) | technology enum [mlcc, aluminum, tantalum, polymer, film, supercap], capacitance =, voltage ≥, tolerance ≤ | [mlcc] dielectric sub; [aluminum, polymer] ripple @ ≥ (A @ Hz, °C), lifetime @ ≥ (h @ °C), size = (D×H mm), polarization sub (polar, bipolar); [tantalum] cathode enum (MnO2, polymer), case = (EIA metric, `3528-21`); [film] dielectric enum (PP, PET, PEN, PPS); [supercap] esr @ ≤, lifetime @ ≥ | esr @ ≤, case =, thickness ≤, safetyClass sub (X1, X2, Y1, Y2), softTermination, voltageAc ≥ |
| inductor (L) | type enum [power, rf, coupled, common-mode], inductance =, current ≥ | [power] isat @ ≥ (A @ % drop), dcr ≤, shielding sub; [rf] srf ≥, q @ ≥; [coupled] windings =, turnsRatio =; [common-mode] lines =, impedance @ ≥ | tolerance ≤, irms @ ≥ (A @ K rise), srf ≥, core enum |
| ferrite (FB) | impedance @ = (Ω @ Hz), current ≥, dcr ≤ | | impedanceAtBias @ ≥ (Ω @ A), lines = |
| diode (D) | type enum [rectifier, schottky, zener, tvs, switching, bridge], voltage ≥, current ≥ | [schottky] forwardVoltage @ ≤, leakage @ ≤; [zener] zenerVoltage @ =, tolerance ≤, power ≥; [tvs] standoff =, breakdown ≥, clamp @ ≤, peakPower @ ≥ (W @ waveform), polarity enum (uni, bi); [switching] trr ≤ | channels =, capacitance ≤, forwardVoltage @ ≤ |
| led (LED) | color enum [red, orange, amber, yellow, green, blue, white, ir, uv, rgb], forwardVoltage @ (V @ A), current ≥ | [red, orange, amber, yellow, green, blue, ir, uv] wavelength @ = (nm, dominant/peak); [white] cct =; [rgb] topology enum (common-anode, common-cathode) | intensity @ ≥, viewingAngle |
| transistor (Q) | type enum [npn, pnp, n-mosfet, p-mosfet, n-jfet, p-jfet, igbt, digital], voltage ≥, current ≥, pinMap = (`1=G,2=S,3=D`) | [n-mosfet, p-mosfet] rdsOn @ ≤ (Ω @ Vgs), vgsTh ≤; [npn, pnp] hfe @ ≥ (@ Ic); [digital] r1 =, r2 = | power ≥, qg @ ≤, vgsMax ≥ |
| ic (U, IC) | none (the MPN is the identity) | | supplyRange ⊇, outputVoltage = |
| crystal (Y) | type enum [crystal, resonator], frequency = | [crystal] loadCapacitance =, tolerance ≤ (ppm @ 25 °C), stability ≤ (ppm), esr ≤, mode enum (fundamental, 3rd-overtone); [resonator] builtInCaps = | driveLevel ≥, aging ≤ |
| oscillator (OSC) | type enum [xo, tcxo, vcxo, ocxo, mems], frequency =, supplyRange ⊇, output enum (cmos, clipped-sine, lvds, lvpecl, hcsl), pin1 enum (oe, standby, nc) | [vcxo] pullRange ≥ | stability ≤, current ≤ |
| connector (J, P, CN, CON, USB) | series =, positions =, rows =, pitch =, gender enum, orientation enum (vertical, right-angle) | | current ≥, voltage ≥, plating enum, matingMpn |
| switch (SW, S, BTN) | type enum [tactile, slide, dip, rotary] | [tactile] force =, height =; [slide, dip] positions =, form enum (SPST, SPDT, DPDT) | current ≥, voltage ≥ |
| relay (K) | coilVoltage =, form enum (1A, 1B, 1C, 2C), contactRatingAc @ ≥ (A @ Vac) or contactRatingDc @ ≥ (A @ V) (at least one) | | coilResistance =, latching |
| fuse (F) | type enum [fuse, resettable], current = (hold current for resettable), voltage ≥ | [fuse] speed enum (fast, slow), breakingCapacity ≥; [resettable] tripCurrent ≤ | i2t, timeToTrip @ ≤ |
| thermistor (RT, TH) | type enum [ntc, ptc], resistance = (at 25 °C), tolerance ≤ | [ntc] bValue @ = (K @ T1/T2) | power ≥, switchTemperature = |
| varistor (RV unambiguous only as stated) | acVoltage =, varistorVoltage =, surgeCurrent ≥ (8/20 µs), energy ≥ | | clampVoltage ≤ |
| optocoupler (stated) | output enum (transistor, darlington, logic, triac), channels =, ctr @ (%, @ If), isolation ≥ (Vrms) | | |
| buzzer (BZ, LS) | type enum (magnetic, piezo), drive enum (self-drive, external), voltage =, frequency = | | spl ≥ |
| battery (BT, BAT) | chemistry enum, size text (`CR2032`), voltage = | | capacity ≥ |
| module (stated) | none (the MPN is the identity) | | certifications ⊇ (FCC ID, IC, CE) |
| mechanical (H, MH, FID, TP) | none | | |
| other | none | | |

Sources: DigiKey parametric selection guides (resistors, ceramic/aluminum/tantalum/polymer/EDLC capacitors, fixed inductors, CM chokes, ferrite beads, crystals, oscillators, fuses, PTC, NTC, varistors, TVS, FETs); JLCPCB part detail (C25804) and BOM/assembly help; Murata (DC bias, bead impedance), TDK (soft termination, rated current, NTC B-values), Coilcraft Doc1140 (Isat definitions), Würth ANP096, ADI AN-1368 (bead DC bias), KEMET (tantalum derating), Vishay (TVS, NTC, X/Y safety), Eaton (PTC), SiTime (OE/ST), TI SLVAE53 (TVS waveforms) and TI/ST ordering-code pages; IPC-2581C TOC, IEC CDD, CycloneDX 1.7, Nexar spec model, Altium ActiveBOM checks, KiBot/KiCost/InteractiveHtmlBom, PCBSync, Sierra Circuits, 7PCB, MacroFab; RFC 8785. Unverified points from the research (Mouser and LCSC attribute names, film capacitor attribute names, the electrolytic 2×/10 °C rule) are not relied on by any rule.
