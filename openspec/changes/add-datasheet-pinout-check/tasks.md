# Tasks

## 1. Manifest record

- [ ] 1.1 Add the optional `pinout` shape (pads map of role and name; `source` with file, page, quote) to `PartEntry` in `src/kicad/parts/manifest.ts`, with parse findings naming the refdes and field for a bad role, an empty pads map, or a missing `source` field; verify with `test/parts-pinout.test.ts` cases for each malformed shape and the existing `test/parts-manifest.test.ts` passing unchanged.

## 2. Citation check

- [ ] 2.1 In new `src/kicad/parts/pinout.ts`, check the citation: path inside the repo root, file exists, quote found (case-insensitive, whitespace runs collapsed) in the file's text or the `.txt` beside it; a PDF with no text beside it is a warning. Verify with tests for a found quote (TSX-3225 style text), a missing quote, a missing file, a path outside the repo, and the PDF-without-text warning, all on temp files.

## 3. Pinout against symbol and footprint

- [ ] 3.1 Implement the pin-role reading (D2: `G`, `GND*`, `AGND`, `DGND`, `PGND`, `VSS*`, `EP` as `gnd`; power types as `power`; `no_connect` as `nc`; other non-numeric names as `signal`; numeric or `~` names as no role) and unit-test the table.
- [ ] 3.2 Implement the pad-set and role rules (D3, D2) and call them per entry from `validatePartsManifest`, after the existing pin-pad check; verify with the stub resolvers: 2-pin `Device:Crystal` on the 3225 four-pad footprint (pads 2 and 4 named), `Crystal_GND23` against a GND24 record (pads 3 and 4 named), `Crystal_GND24` passing, a pad-count mismatch, and a numbered-pin symbol with no role finding.
- [ ] 3.3 Add the same-library variant suggestion (D4), up to three names that pass the record; verify the 2-pin crystal finding names `Device:Crystal_GND24` and not `Device:Crystal_GND23`, and the GND23 finding names `Device:Crystal_GND24`.
- [ ] 3.4 Check derived passives (D6): a `package: "3225"` crystal whose record grounds pads 2 and 3 gets a finding that says to give `libId` and `footprint` and names `Device:Crystal_GND23`; verify with a test.

## 4. Prompt and tool description

- [ ] 4.1 Document the `pinout` record and its checks in the `draft_bom` description (`src/agent/tools.ts`) and add the request to the stage-3 prompt (`src/commands/create.ts`), without making it a completion condition; verify with a prompt test asserting `pinout` and the citation are named, and the existing stage-3 prompt tests passing.

## 5. Spec and verification

- [ ] 5.1 Add AC-22 (datasheet pinout check) to `openspec/specs/SPEC.md`, one bullet per requirement above; verify `openspec validate add-datasheet-pinout-check` passes.
- [ ] 5.2 Run `npm run typecheck`, `npm run build` and `npm test`; all pass except tests that fail the same way on main for environmental reasons (no kicad-cli or no installed libraries), named in the PR.
