# add-datasheet-pinout-check: Proposal

## Why

A part's pin count and pin roles come from the KiCad symbol the part-selection stage picks, and nothing checks that symbol against the part's datasheet. Issue #472 showed the cost: a 4-pad 3225 crystal (pads 1 and 3 the crystal, pads 2 and 4 ground on the lid, per the NDK NX3225SA, Epson TSX-3225 and Abracon ABM8 datasheets) met code that assumed every crystal has two pins, and its load capacitors were not placed beside it. The draft-engine fix (the symbol's own pins, not an assumed count) closes that bug, but the reviewer's point stands: the pinout should be confirmed against the datasheet, not assumed. The same gap lets a `Crystal_GND23` stand in for a `Crystal_GND24` part (ground on pad 3 instead of pad 4), which passes every check today and grounds a crystal terminal on the built board.

## What Changes

- **Recorded datasheet pinout in the parts manifest**: a `docs/parts.intent.json` entry MAY carry a `pinout` record: each pad number with its role (`signal`, `gnd`, `power`, `nc`) and pin name as the datasheet gives them, plus a `source` citing the datasheet file, page and a verbatim quote of the pin table line. The agent writes it after reading the datasheet; the validator never parses a PDF.
- **Mechanical citation check**: the cited file must exist in the repo, and the quote must occur in its extracted text, so a human can confirm the record offline with grep. A citation the validator cannot check (no extracted text beside a PDF) is a warning, not a finding.
- **Pinout checked against symbol and footprint** by the stage-3 validator (`draft_bom` and the stage gate): the recorded pads must be pads of the footprint and cover all its electrical pads, and every electrical pad the record does not mark `nc` must have a symbol pin (a 2-pin `Device:Crystal` on a part recorded with four pads fails here: its pins 1 and 2 land on pads 1 and 2, leaving pads 3 and 4 with no pin); mechanical, heatsink and exposed pads keep the exemption the existing pin-pad check gives them. Where the symbol states a pin's role (by a ground name such as KiCad's crystal `G` or an IC's `GND` or `VSS`, or by a `power_in`/`power_out` or `no_connect` pin type), that role must match the record, so a `gnd` pad on a signal pin or a `signal` pad on a ground pin fails. Each finding names the refdes, the pads in conflict and, where the same library holds a variant of the symbol that fits the record (for example `Device:Crystal_GND24` for a crystal recorded with ground on pads 2 and 4), that variant.
- **Optional by design**: an entry with no `pinout` is validated exactly as today. Without fetched datasheets (the research tools of `add-part-research-tools` are not built yet, and every repo starts without them), nothing changes.
- **Stage-3 prompt** asks for a `pinout` record on any part whose datasheet is in the repo, crystals and other parts with ground or no-connect pads first.

## Capabilities

### New Capabilities

_None._

### Modified Capabilities

- `create-pipeline`: the stage-3 parts manifest gains the optional `pinout` record, and the stage-3 validator (behind `draft_bom`, the completion check and the finish-time gate) gains the citation check and the pinout-against-symbol-and-footprint check; the stage-3 prompt asks for the record.

## Impact

- **Code**: `src/kicad/parts/manifest.ts` (the `pinout` shape and its parse findings), new `src/kicad/parts/pinout.ts` (citation and role checks, variant suggestion), `src/kicad/parts/validate.ts` (calls it per entry; `ValidateOptions` gains the repo root, and `SymbolResolverLike` gains a listing of a library's symbol names), `src/kicad/draft/symsource.ts` (`SymbolSource` implements the listing from its existing library cache), `src/kicad/parts/stage.ts` (passes the repo root to the validator), `src/agent/tools.ts` (`draft_bom` description documents the record), `src/commands/create.ts` (stage-3 prompt line).
- **Tests**: `test/parts-pinout.test.ts` with the crystal cases from #472 and the GND23/GND24 swap, on the stub resolvers the manifest tests already use, extended with the library listing; existing manifest tests unchanged.
- **Docs**: SPEC.md gains AC-24 (AC-23 is reserved by add-part-verification).
- **Unchanged contracts**: everything is local file reads, so `check`/`verify` stay LLM-free and network-free; spec gating, the verification gate, the obligations ledger and secrets handling are untouched; no KiCad file is written; no new dependency.
- **Relation to other changes**: complements `add-part-research-tools`, whose `fetch_datasheet` cache (`.copperhead/datasheets/` with `.pdf.txt` beside each PDF) is the expected citation target, but does not depend on it: a datasheet committed by hand with its text works the same.
