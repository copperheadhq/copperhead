# add-datasheet-pinout-check: Design

## Context

Stage 3 writes `docs/parts.intent.json`; one validator (`validatePartsManifest`) sits behind `draft_bom`, the completion check and the finish-time gate (structured-part-selection, AC-19.3). It already resolves each entry's symbol pin table and footprint pad set (cached by mtime, AC-19.8) and compares the two: a pin with no pad is a finding, and an unpinned pad is a finding only when the library ships a variant that fits. Neither side is compared with the datasheet. KiCad's crystal symbols type every pin `passive` and name ground pins `G` (`Crystal_GND24`: pins `1`, `G`, `3`, `G`; `Crystal_GND23`: `1`, `G`, `G`, `4`), so a pin's role is sometimes in the symbol and sometimes not. See proposal.md for the motivation.

## Goals / Non-Goals

**Goals:**

- A datasheet's pin table becomes a checkable record in the manifest, with a citation a human can confirm offline.
- A symbol or footprint that contradicts the record fails stage 3 with a finding the model can act on in one edit.
- Fully deterministic and local: no PDF parsing, no network, no LLM in the validator.

**Non-Goals:**

- Fetching datasheets. That is `add-part-research-tools`; this change reads whatever datasheet text is in the repo.
- Extracting pin tables from PDFs automatically.
- Checking stage-4 wiring against the record (a `gnd` pad on a non-ground net). Useful where the symbol names its pins by number only; left as a follow-up so this change stays a stage-3 contract.
- Making `pinout` required, or changing the `verified` flag or the BOM.md render.

## Decisions

### D1. The model records the pinout; the validator checks it

The agent reads the datasheet text and writes `pinout: { pads: { "1": { role: "signal", name: "Xtal" }, "2": { role: "gnd" }, ... }, source: { file, page, quote } }`. The validator compares that record with the symbol and footprint. Alternative considered: parse the pin table from the PDF in the validator. Rejected: pin tables differ in layout across vendors, text extraction mangles tables (the TSX-3225 table extracts as scattered `#1 #2 #3 #4` lines), and the gate would then depend on an extractor's version. The model is good at reading a table; the machine is good at checking a recorded claim. Same split as `draft_schematic`: the model authors intent, the engine verifies it.

### D2. Four roles, compared only where both sides state one

Roles are `signal`, `gnd`, `power` and `nc`. The symbol side's role is read from the pin: name `G`, `GND*`, `AGND`, `DGND`, `PGND`, `VSS*` is `gnd`; a pin named `EP` (or `PAD`) has no role, because an exposed pad is ground on many parts but V−, a supply or must float on others, and only the datasheet (the record) says which; type `power_in`/`power_out` with any other name is `power`; type `no_connect` is `nc`; a non-numeric name otherwise is `signal`; a pin named only by its number (or `~`) has no role. Power is read from the pin type, never from a name such as `VDD`: a passive-typed `VDD` pin reads `signal`, and a supply pin a symbol types `power_in` reads `power` whatever it is called. A role conflict is reported only when both sides state a role. Consequence for crystals: `Device:Crystal_GND23` (pins `1`, `G`, `G`, `4`) checked against a GND24 record (`signal`, `gnd`, `signal`, `gnd`) conflicts on pad 3 only (`signal` on a `G` pin); pad 4 sits on pin `4`, which has no role, so the swap is caught once, through pad 3. Alternative considered: treat a numerically named passive pin as `signal`. Rejected: KiCad names many passive pins by number, and that would flag correct symbols.

### D3. Pad-set rules come first

Before roles. The footprint's pads are taken as a set of numbers (pads sharing a number, such as an exposed pad split into a paste grid, count once) and split the way the existing pin-pad check splits them (`src/kicad/parts/pads.ts`): *exempt* pads are mechanical by KiCad's naming (`isMechanicalPad`: unnumbered, `MP*`, `SH*`, `S*`, `EP*`, `NC*`), heatsink pads by the library's property, and the exposed pad of a footprint named for one (`exposedPads`); every other pad is *electrical*. The record's pad numbers must include every electrical pad and must all be pads of the footprint; the record MAY also list exempt pads (an exposed ground pad, say), which are then compared for role where the symbol has a pin for them but never need one. Every electrical pad not recorded `nc` must have a symbol pin. This is the rule that catches a 2-pin `Device:Crystal` on a part whose datasheet lists four pads: its pins 1 and 2 land on pads 1 and 2, so pads 3 and 4 have no pin; pad 2, recorded `gnd`, carries crystal terminal pin 2, which D2 cannot flag because the pin is named by number, so the finding names it as well ("pad 2 recorded `gnd` carries symbol pin 2") whenever the pad-set rule already fires. An `nc` pad may have no pin, or a pin of role `nc` or none.

### D4. Variant suggestion from the same library

On a role or pad-set finding, the validator lists the symbols in the same library whose name begins with the chosen symbol's base name (the part before the first `_`), checks each against the record with the same rules, and names up to three that pass. For `Device:Crystal` recorded with `gnd` on 2 and 4 this names `Device:Crystal_GND24` and never `Device:Crystal_GND23`. Alternative: a hand table of crystal variants. Rejected: the rule is general (op-amp, regulator and connector variants follow the same naming) and needs no upkeep. Cost: one library listing per finding. The validator's symbol resolver (`SymbolResolverLike`, today `resolve(libId)` only) gains a method listing a library's symbol names; `SymbolSource` serves it from the library files it already reads and caches by (file, mtime) as AC-19.8 does for pin tables, and the test stubs implement it over their fixed tables. The existing variant lookup (`footprints.variantCovering`) is footprint-side and is not reused.

### D5. Citation is checked by text match

`source.file` is a repo-relative path that must exist inside the repo root (the file tools' sandbox rule); `ValidateOptions` gains that root, passed by its one caller (`src/kicad/parts/stage.ts`), which already holds it. The quote is matched, case-insensitive with whitespace runs collapsed, against the text beside it: the file itself when it is text, else `<file>.txt`, i.e. `X.pdf.txt` beside `X.pdf` (the `add-part-research-tools` D6 convention). A missing file or a quote not found is a finding; a PDF with no text beside it is a warning, because the record may well be right and only the machine cannot confirm it. Alternative: hash-pin the file. Deferred to the research-tools index, which already records hashes.

### D6. Passives derived from `package`

A crystal given as `package: "3225"` gets `Device:Crystal_GND24` from the passive table. Its `pinout` is checked against the derived symbol and footprint the same way; when they do not fit, the finding says to give `libId` and `footprint` explicitly, naming the variant from D4.

## Risks / Trade-offs

- [The model records a wrong pinout that happens to match a wrong symbol] → the quote must appear in the datasheet text, so a reviewer can find the line with grep; this check confirms the record agrees with the design, not that the datasheet was read right.
- [A thermal pad numbered differently on the datasheet and the footprint] → the finding names both sets, and the model records the footprint's number with the datasheet's name; the check compares numbers only.
- [Role name list misses a vendor's ground name] → an unknown name is `signal` only when non-numeric; a missed ground name produces a finding the model can see and the list can grow; tests pin the list.
- [Optional record is never written] → expected until datasheets are in the repo; the prompt asks for it where a datasheet exists, and no gate requires it.

## Unchanged Invariants

The pinout check adds stage-3 findings and nothing else. Edit tools stay structurally absent until a proposal validates; mutations stay verification-gated (ERC/DRC, repair up to `maxRepairCycles`, rollback); `check`/`verify` stays LLM-free and network-free (the check is local file reads); no KiCad file is written or serialized from a parse tree; the obligations ledger is unchanged; transcripts keep redacting secrets, and `.env` and `.copperhead/runs/` stay gitignored.

## Migration Plan

None. Existing manifests have no `pinout` and validate exactly as before; the record is additive in a `version: 1` manifest.
