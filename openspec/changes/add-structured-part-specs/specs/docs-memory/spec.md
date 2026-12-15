# docs-memory — Delta Spec

## ADDED Requirements

### Requirement: Parts manifest version 2

`parseManifest` SHALL accept versions 1 and 2 and refuse any other naming both. A version 2 entry MAY carry `category`, `manufacturer`, `specs`, `suppliers` (`{supplier: jlcpcb|lcsc|digikey|mouser|other, partNumber}`), `alternates` (`{manufacturer, mpn}`) and `singleSource`; their JSON types SHALL be shape findings. A version 1 manifest SHALL be validated and rendered exactly as before, whatever extra keys it carries.

#### Scenario: Version 1 is unaffected

- **WHEN** a version 1 manifest carries a `specs` object with an unreadable rating
- **THEN** it renders byte-identically to before and no finding is raised

### Requirement: One category registry and one unit parser

Required, conditionally required and optional fields per category, each with a kind and a substitution rule, SHALL come from one registry, applied by iteration with no per-category or per-discriminator code. The categories SHALL be capacitor, resistor, inductor, ferrite, diode, led, transistor, ic, crystal, oscillator, connector, switch, relay, fuse, thermistor, varistor, optocoupler, buzzer, battery, module, mechanical and other. A category MAY name a discriminator field whose value adds required fields (capacitor `technology`, led `color`, resistor/inductor/diode/transistor/fuse/switch/thermistor/crystal/oscillator `type`). A discriminator SHALL be a required field of its category, and every value a conditional requirement names SHALL be a legal value of that discriminator. A missing category SHALL be inferred only from a prefix with one meaning; a stated category that does not fit the refdes prefix SHALL be an error. Field kinds SHALL be quantity, percent, ppm, enum, text, int, range and conditioned. Ratings SHALL be parsed by one parser that accepts SI prefixes, RKM, fractions and tolerances, refuses a prefix the unit does not use, refuses `M` on a capacitance, and allows a missing unit only for a resistance or a prefixed capacitance or inductance.

#### Scenario: Category conflict

- **WHEN** C5 is given `"category": "resistor"`
- **THEN** the finding names C5 and says the category does not fit prefix C

#### Scenario: A MOSFET without Rds(on) is incomplete

- **WHEN** Q1 is `{"category": "transistor", "specs": {"type": "n-mosfet", "voltage": "30V", "current": "5A", "pinMap": "1=G,2=S,3=D"}}` with no `rdsOn` or `vgsTh`
- **THEN** Q1 has gaps for `rdsOn` and `vgsTh`, and `export bom` refuses without `--allow-incomplete`

#### Scenario: A current-sense resistor needs its terminals

- **WHEN** R7 has `"type": "current-sense"` and states resistance, tolerance, power and composition but not `terminals` or `tempco`
- **THEN** R7 has gaps for `terminals` and `tempco`

#### Scenario: No guessed unit

- **WHEN** a capacitor's `specs.voltage` is `"25"`
- **THEN** the error says it has no unit and to write it like `25V`

#### Scenario: Discriminator adds requirements

- **WHEN** C10 has `"technology": "aluminum"` and no `ripple` or `lifetime`, and C11 has `"technology": "mlcc"` and no `ripple`
- **THEN** C10 has gaps for `ripple` and `lifetime` and C11 has none for them

#### Scenario: Range is closed

- **WHEN** an entry's `tempRange` is `"..125°C"`
- **THEN** the error says the range needs both ends, like `-40°C..125°C`

### Requirement: Part-data errors and gaps

Version 2 part data SHALL be checked into errors (unknown key, unknown or conflicting category, unreadable spec, a conditioned rating without its condition, a placeholder string in any field, primary rating disagreeing with Value, unknown supplier, malformed or conflicting LCSC numbers, two numbers for one named distributor, an alternate that is the part itself (equal MPN key and canonical manufacturer), an alternate spec that the comparator finds a mismatch, `singleSource` beside alternates, `noPart` with order data, a part narrower than the project `requirements`, entries for one MPN that disagree, one LCSC number on two MPNs), gaps (category, MPN, manufacturer, footprint unless off-board, supplier, an alternate from another manufacturer or `singleSource`, each required or discriminator-required spec, a `tempRange` or qualification the project `requirements` need) and warnings (lookalike MPNs, a lifecycle of `nrnd` or `ltb`). A `lifecycle` of `obsolete` SHALL be an error. Warnings SHALL NOT block anything. A `noPart` entry SHALL have no gaps. The stage-3 validator SHALL report errors as findings and SHALL NOT report gaps.

#### Scenario: Stage 3 is not blocked by research

- **WHEN** `draft_bom` validates a version 2 manifest whose only issue is missing alternates
- **THEN** it reports clean and renders BOM.md

### Requirement: Version 2 render

A version 2 manifest SHALL render with Manufacturer, LCSC, Category, Specs and Alternates columns after the version 1 columns; an inferred category SHALL be marked `(inferred)`, and an unverified part with an LCSC number but no MPN SHALL carry `(UNVERIFIED)` on the LCSC cell. Every BOM.md reader SHALL read an escaped `\|` as a pipe inside its cell.

#### Scenario: Render reads back as the same order

- **WHEN** a version 2 manifest is rendered and the render is read by the BOM.md reader
- **THEN** every supplier export from the render equals the export from the manifest

### Requirement: `parts import`, `parts check`, `parts render`

`parts import` SHALL write a version 2 manifest from BOM.md, or upgrade a version 1 manifest, and re-render BOM.md. It SHALL split grouped refdes rows one entry per refdes, read a rating into a spec field only when exactly one typed field reads it, and list what it left empty. Before writing it SHALL require every supplier export, with and without unverified rows, to equal the one from its source with grouped rows split into the parts they name (which a cart then counts one by one), apart from a placeholder manufacturer or footprint left blank and MPNs that differ only in spacing joined on one line, each of which it SHALL name. It SHALL write nothing on an unreadable refdes or a refdes in two rows, SHALL refuse to replace a version 2 or unreadable manifest without `--force`, SHALL keep each replaced file under `.copperhead/backups/<time>/`, and SHALL write nothing with `--dry-run`. `parts check` SHALL exit 1 while the manifest is absent or invalid or has any error or gap. `parts render` SHALL rewrite only a BOM.md that differs from the render, backing it up.

#### Scenario: Import keeps the order

- **WHEN** `parts import` runs on a BOM.md with decorated LCSC cells and a grouped `C5-C8` row
- **THEN** the manifest has C5, C6, C7 and C8 as separate entries with normalized LCSC numbers, every supplier CSV has the same order lines, and the note says the carts now count four parts for that row

#### Scenario: Ambiguous token is left for the user

- **WHEN** a diode's Value is `5V`
- **THEN** no spec is written and the import notes that it could be `voltage` or `forwardVoltage`

#### Scenario: Duplicate refdes stops the import

- **WHEN** BOM.md lists R1 in two rows
- **THEN** the import exits non-zero naming both rows and writes nothing

### Requirement: Conditioned ratings

A field of kind conditioned SHALL be written `<value> @ <condition>[, <condition>]`, each condition read by its own kind (a quantity, a percent, a `T1/T2` temperature pair, a waveform enum). A conditioned field without its condition SHALL be an error naming the rewrite. Conditioned values SHALL compare only when every condition is equal.

#### Scenario: Rds(on) without gate voltage

- **WHEN** Q1 is an n-mosfet with `"rdsOn": "45mΩ"`
- **THEN** the error says on-resistance needs its gate voltage, like `"45mΩ @ 4.5V"`, and `--allow-incomplete` does not skip it

### Requirement: Common fields and project requirements

A version 2 entry MAY carry `tempRange`, `qualifications`, `msl`, `rohs`, `dnp` and `lifecycle`; a supplier entry MAY carry `packaging`. The manifest MAY carry a top-level `requirements` (`tempRange`, `qualifications`, `rohs`). When it does, every orderable part SHALL state a `tempRange` containing it (absent: gap; narrower: error), SHALL list every required qualification that applies to its category or a better grade of it (absent: gap; an AEC standard applies only to the kinds of part it covers, and covered parts that none of the required standards reaches SHALL be named in a warning) and SHALL be `rohs: true` when required. Mounting, pad count and a chip case the footprint name encodes SHALL NOT be stored; they are read from the footprint. A case the footprint does not determine (a tantalum or polymer capacitor's EIA metric case with height code) SHALL be stated in `specs.case`; `check` SHALL compare its EIA size with the footprint's and SHALL NOT compare the height.

#### Scenario: Part narrower than the product

- **WHEN** `requirements.tempRange` is `-40°C..105°C` and U3 states `0°C..70°C`
- **THEN** the error names U3, both ranges and says the part does not cover the product's range

#### Scenario: An AEC standard asks the parts it covers

- **WHEN** `requirements.qualifications` is `AEC-Q100-G1, AEC-Q200-G1`, U1 lists `AEC-Q100-G0` and R1 lists `AEC-Q200-G1`
- **THEN** neither is a gap

### Requirement: One three-valued comparator

A single pure function SHALL compare an original and a substitute value of one registry field by the field's rule (eq, atLeast, atMost, contains, enumEq, or an explicit substitutes allowlist) and return match, mismatch or unknown. A value missing on either side, or conditions that differ, SHALL give unknown. An alternate MAY carry `specs`, `tempRange` and `qualifications`; each stated value SHALL be compared with the part, and a mismatch SHALL be an error. Unknown SHALL never count as a match.

#### Scenario: Alternate with a lower voltage

- **WHEN** C5 is 10uF 25V X7R and its alternate states `"voltage": "16V"`
- **THEN** the error names C5, the alternate and says 16V is less than 25V

#### Scenario: Asymmetric tolerance

- **WHEN** a part's tolerance is `+30/-10%` and its alternate's is `±20%`
- **THEN** the comparison is a mismatch

#### Scenario: Dielectric upgrade allowed, downgrade refused

- **WHEN** an X7R part's alternate states C0G, and another X7R part's alternate states Y5V
- **THEN** the first compares match and the second mismatch

#### Scenario: Tolerance in the rating's own unit

- **WHEN** a 4.7pF part's tolerance is `±0.25pF` and its alternate's is `±5%`, and another such part's alternate states `±10%`
- **THEN** the first compares match and the second mismatch

#### Scenario: Different test conditions are unknown

- **WHEN** an inductor states `"isat": "3A @ 30%"` and its alternate `"isat": "3.2A @ 10%"`
- **THEN** the comparison is unknown, reported in `--json`, and is neither an error nor a match

### Requirement: Entries for one part agree

Entries whose MPN keys are equal SHALL agree on canonical manufacturer, category, every parsed spec, `tempRange`, `qualifications`, supplier numbers and alternates; a field both state differently SHALL be an error naming both refdes and the field, and a field only one of them states SHALL NOT be. An alternate named in more than one entry, or used elsewhere as a part, SHALL agree on every rating both state under the same conditions. Differing footprints SHALL be a warning naming both and SHALL NOT block the export. One LCSC number on entries with different MPN keys SHALL be an error. The MPN key SHALL be NFKC, trimmed, without internal whitespace and uppercased, and SHALL NOT fold `O`/`0` or `I`/`1` or strip a suffix; keys equal only after such folding SHALL be a warning. Manufacturer names SHALL be compared through one alias table (including acquired brands) and kept as written in output; an unknown manufacturer SHALL NOT be a finding. An alternate from the same canonical manufacturer SHALL NOT satisfy the second-source gap.

#### Scenario: One alternate rated two ways

- **WHEN** C1 and C2 both name the alternate TDK `ALT1`, one with voltage `25V` and the other with `50V`
- **THEN** the error names C1, C2 and the voltage field

#### Scenario: One part on two land patterns

- **WHEN** Q1 and Q2 have one MPN and the footprints `TO-220-3_Vertical` and `TO-220-3_Horizontal`
- **THEN** `parts check` warns naming both, and the export is written with one JLCPCB line for each footprint

#### Scenario: Same MPN, different voltage

- **WHEN** C5 and C9 both have MPN `CL21A106KAYNNNE` and specs.voltage `25V` and `16V`
- **THEN** the error names C5 and C9 and the voltage field

#### Scenario: One LCSC number, no MPN

- **WHEN** R1 is 10k and R2 is 22k, both with LCSC number C25804 and at least one without an MPN
- **THEN** the error names R1, R2 and the number

#### Scenario: Value and spec disagree

- **WHEN** R1 has value `22k 1%` and `specs.resistance` `10k`
- **THEN** the error names both

#### Scenario: One entry says less

- **WHEN** C5 and C9 have one MPN and only C5 states `tempRange`
- **THEN** there is no disagreement finding

#### Scenario: One part number, two makers

- **WHEN** Q1 is a `2N7002` from `Nexperia` and its alternate is a `2N7002` from `onsemi`
- **THEN** the alternate is accepted and closes the second-source gap

#### Scenario: Acquired brand is the same maker

- **WHEN** U2's manufacturer is `Linear Technology` and its only alternate's is `Analog Devices`
- **THEN** the second-source gap remains, saying the alternate is from the same manufacturer

### Requirement: Manifest agrees with the schematic

With a version 2 manifest and a schematic, `check` SHALL report as drift, per refdes: an entry's `dnp` differing from the symbol's `(dnp …)`; an orderable entry (neither `noPart` nor `dnp`) for a symbol with `(in_bom no)`; a symbol `MPN`, `Manufacturer` or `LCSC` field (with the aliases `manf#`, `MFR`, `LCSC Part #`, `JLCPCB Part #`, any case) differing from the manifest, naming both values and that the manifest is the source; a finding of the stage-3 pin-to-pad check (`checkPinsAgainstPads`, pins matched by number, with its mechanical, shield, heatsink and exposed-pad exemptions); and a stated passive `specs.case` differing from the footprint name's case. A symbol field that is absent or a placeholder SHALL NOT be reported. The flags SHALL be read as KiCad applies them, a sheet's flag covering every part under it, and every unit of a multi-unit part SHALL be compared. The schematic SHALL be read only. `draft_schematic` SHALL write `(dnp yes)` for a part the manifest marks `"dnp": true`, and `sync` SHALL NOT propose changing the manifest to match a symbol's field.

#### Scenario: Exposed pad is not drift

- **WHEN** U2's symbol has pins 1–8 and its footprint `Package_DFN_QFN:DFN-8-1EP_3x3mm_P0.5mm_EP1.66x2.38mm` has pads 1–9, pad 9 being the exposed pad
- **THEN** `check` reports no drift for U2

#### Scenario: Tantalum case checked against the footprint

- **WHEN** C3 is a tantalum capacitor with `specs.case` `3528-21` on footprint `Capacitor_Tantalum_SMD:CP_EIA-6032-28_Kemet-C`
- **THEN** `check` reports drift naming C3, the stated case and the footprint's case

#### Scenario: A lower tantalum on the taller footprint

- **WHEN** C4 has `specs.case` `3528-12` on footprint `Capacitor_Tantalum_SMD:CP_EIA-3528-21_Kemet-B`
- **THEN** `check` reports no case drift for C4

#### Scenario: DNP disagrees

- **WHEN** R7 has `"dnp": true` in the manifest and `(dnp no)` in the schematic
- **THEN** `check` exits 1 naming R7 and both values

#### Scenario: A sheet that is not fitted

- **WHEN** R10 has no `dnp` in the manifest and is drawn on a sheet whose sheet symbol is `(dnp yes)`
- **THEN** `check` reports that R10 is fitted in the manifest and not fitted in the schematic

#### Scenario: Drafting a part that is not fitted

- **WHEN** R2 has `"dnp": true` in the manifest and `draft_schematic` draws it
- **THEN** its symbol is `(dnp yes)` and `check` reports no drift for R2

#### Scenario: Stale symbol MPN

- **WHEN** U1's symbol has field `MPN` = `STM32F103C8T6` and the manifest says `STM32F103CBT6`
- **THEN** `check` reports the difference and says to edit the manifest or the symbol, and nothing is rewritten

### Requirement: Generated JSON Schema and deterministic writes

A JSON Schema (draft 2020-12) for version 2 SHALL be generated from the registry and shipped as `schemas/parts-intent.v2.schema.json`; the committed file SHALL equal the generated one, and it SHALL NOT refuse a manifest the validator accepts. `$schema` SHALL be a known manifest key, and an unknown top-level key SHALL be a finding. Every manifest writer SHALL write keys in one fixed order and entries in natural refdes order. `parts check --json` and `export bom --json` SHALL carry `manifestSha256`, the SHA-256 of the manifest's RFC 8785 canonical form, and the version 2 BOM.md render SHALL name it.

#### Scenario: Misspelled requirements

- **WHEN** a version 2 manifest has a top-level key `requirments`
- **THEN** it is reported as not a manifest field, and the schema refuses it too

#### Scenario: Same content, same hash

- **WHEN** a manifest is re-saved with its keys in another order and different whitespace
- **THEN** `manifestSha256` is unchanged
