# docs-memory — Delta Spec

## ADDED Requirements

### Requirement: Parts manifest version 2

`parseManifest` SHALL accept versions 1 and 2 and refuse any other naming both. A version 2 manifest SHALL carry a `components` map whose values MAY carry `category`, `manufacturer`, `mpn`, `specs`, `suppliers` (`{supplier: jlcpcb|lcsc|digikey|mouser|other, partNumber}`), `alternates` (`{manufacturer, mpn}`), `singleSource` and `verified`; their JSON types SHALL be shape findings. `create` SHALL write version 2. A version 1 manifest SHALL be validated and rendered exactly as before, whatever extra keys it carries.

#### Scenario: Version 1 is unaffected

- **WHEN** a version 1 manifest carries a `specs` object with an unreadable rating
- **THEN** it renders byte-identically to before and no finding is raised

### Requirement: Part data is stated once per component

A version 2 entry SHALL name its component by id in `component` and SHALL carry only what belongs to its place on the board (`ref`, `value`, `group`, `package`, `libId`, `footprint`, `rationale`, `dnp`, `offBoard`, `noPart`). An entry naming an unknown component, and part data written on an entry, SHALL be errors; an orderable entry with no `component` SHALL be a gap; a component no entry uses SHALL be a warning. Every reader SHALL use the resolved part: the entry joined with its component, with `package` expanded. Every writer that creates a component SHALL generate its id from the MPN key, else the LCSC number, else the first refdes.

#### Scenario: Forty capacitors, one component

- **WHEN** C1 to C40 name one component that is complete
- **THEN** its data is written once, no entry has a gap, and the DigiKey CSV has one line for the 40 parts

#### Scenario: Dangling component

- **WHEN** C5 names a component that is not in `components`
- **THEN** the error names C5 and the id, and the export refuses whatever the flags

#### Scenario: Shorthand and spelled-out passive

- **WHEN** R1 gives `"package": "0603"` and R2, with the same component, gives `"footprint": "Resistor_SMD:R_0603_1608Metric"`
- **THEN** neither has a footprint gap and there is no two-footprints warning

### Requirement: What the design states is read from it

When a component does not state its category's primary rating, it SHALL be read from the entry's `value`; a connector's `positions`, `rows`, `pitch` and `orientation` SHALL be read from a footprint name that gives them. A stated value that differs from the one read SHALL be an error naming both. A field neither states SHALL be a gap when required. A transistor's `pinMap` SHALL NOT be derived from its symbol.

#### Scenario: Rating in the Value

- **WHEN** R1 has value `10k` and its component states no `resistance`
- **THEN** R1 has no gap for `resistance` and its resolved resistance is 10 kΩ

#### Scenario: Connector geometry

- **WHEN** J1 has footprint `Connector_PinHeader_2.54mm:PinHeader_2x02_P2.54mm_Vertical` and its component states none of the four fields
- **THEN** J1 resolves to 4 positions, 2 rows, 2.54mm pitch and vertical, with no gap for them

### Requirement: One category registry and one unit parser

Required, conditionally required and optional fields per category, each with a kind and a substitution rule, SHALL come from one registry, applied by iteration with no per-category or per-discriminator code. The categories SHALL be capacitor, resistor, inductor, ferrite, diode, led, transistor, ic, crystal, oscillator, connector, switch, relay, fuse, thermistor, varistor, optocoupler, buzzer, battery, module, mechanical and other. A category MAY name a discriminator field whose value adds required fields (capacitor `technology`, led `color`, resistor/inductor/diode/transistor/fuse/switch/thermistor/crystal/oscillator `type`). A discriminator SHALL be a required field of its category, and every value a conditional requirement names SHALL be a legal value of that discriminator. A missing category SHALL be inferred only from a prefix with one meaning; a stated category that does not fit the refdes prefix SHALL be an error. Field kinds SHALL be quantity, percent, ppm, enum, text, int, range and conditioned. Ratings SHALL be parsed by one parser that accepts SI prefixes, RKM, fractions and tolerances, refuses a prefix the unit does not use, refuses `M` on a capacitance, and allows a missing unit only for a resistance or a prefixed capacitance or inductance. A range's ends MAY be joined by `..`, `to`, `~` or an en dash. A Value cell with a comma between digits SHALL give no reading, and on a part whose category has a primary rating SHALL be an error.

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

#### Scenario: A datasheet range reads

- **WHEN** an entry's `tempRange` is `"-40°C–125°C"`, with an en dash
- **THEN** it reads as -40 °C to 125 °C

#### Scenario: A decimal comma is not read as another rating

- **WHEN** R1 names a component with `"resistance": "7k"` and R1's `value` is `"4,7k"`
- **THEN** the error says the value has a comma between digits and to write it without one, and no reading of `4,7k` matches `7k`

#### Scenario: A comma beside a chip size only separates

- **WHEN** C1's `value` is `"0402,100nF"`
- **THEN** it reads as 100 nF with no comma error, in `parts import`, `parts check` and the export

### Requirement: Part-data errors and gaps

Version 2 part data SHALL be checked into errors (unknown key, the component errors above, unknown or conflicting category, unreadable spec, a conditioned rating without its condition, a placeholder string in any field but `value`, a comma between digits (not one beside a chip size) in the Value of a part with a primary rating, primary rating disagreeing with Value, unknown supplier, malformed or conflicting LCSC numbers, two numbers for one named distributor, an alternate that is the part itself (equal MPN key and canonical manufacturer), an alternate spec that the comparator finds a mismatch, `singleSource` beside alternates, `noPart` with order data, a part narrower than the project `requirements`, two components for one MPN, entries of one component with different ratings, one LCSC number on two components), gaps (an empty or placeholder `value`, an entry's component, category, MPN, manufacturer, footprint unless off-board, supplier, an alternate from another manufacturer or `singleSource`, each required or discriminator-required spec, a `tempRange` or qualification the project `requirements` need) and warnings (lookalike MPNs, a lifecycle of `nrnd` or `ltb`). A `lifecycle` of `obsolete` SHALL be an error. Warnings SHALL NOT block anything. A `noPart` entry SHALL have no gaps. The stage-3 validator SHALL report errors as findings and SHALL NOT report gaps as findings; `draft_bom` SHALL print the number of gaps of each kind as a note.

#### Scenario: An empty Value is missing data

- **WHEN** J1's `value` is `""` and H1, a `noPart` mounting hole, has `"value": "-"`
- **THEN** J1 has a gap saying to write the value drawn on the schematic, and H1 has no finding

#### Scenario: Stage 3 is not blocked by research

- **WHEN** `draft_bom` validates a version 2 manifest whose only issue is missing alternates
- **THEN** it reports clean, renders BOM.md and notes how many alternates are missing

### Requirement: Version 2 render

A version 2 manifest SHALL render with Manufacturer, LCSC, Category, Specs and Alternates columns after the version 1 columns; an inferred category SHALL be marked `(inferred)`, and an unverified part with an LCSC number but no MPN SHALL carry `(UNVERIFIED)` on the LCSC cell. A BOM.md reader SHALL read a version 2 render's UNVERIFIED flag only from the MPN and LCSC cells, so a rationale that says "unverified" does not unverify a part. Every BOM.md reader SHALL read an escaped `\|` as a pipe inside its cell.

#### Scenario: Render reads back as the same order

- **WHEN** a version 2 manifest is rendered and the render is read by the BOM.md reader
- **THEN** every supplier export from the render equals the export from the manifest

### Requirement: `parts import`, `parts check`, `parts render`

`parts import` SHALL write a version 2 manifest from BOM.md, or upgrade a version 1 manifest, and re-render BOM.md. It SHALL split grouped refdes rows one entry per refdes, read a rating into a spec field only when exactly one typed field reads it, and list what it left empty. Before writing it SHALL require every supplier export, with and without unverified rows, to equal the one from its source with grouped rows split into the parts they name (which a cart then counts one by one), apart from a placeholder manufacturer or footprint left blank, MPNs that differ only in spacing joined on one line, and a manufacturer or LCSC number that one row of an MPN states filled into another row of that MPN that leaves it blank, each of which it SHALL name. It SHALL write nothing on an unreadable refdes or a refdes in two rows, SHALL refuse to replace a version 2 or unreadable manifest without `--force`, SHALL keep each replaced file under `.copperhead/backups/<time>/`, a directory git ignores, SHALL write the manifest and BOM.md together or neither, naming the backups when a write fails, and SHALL write nothing with `--dry-run`. It SHALL group entries into components by MPN key, else LCSC number, else refdes, keeping the three apart, SHALL mark a component `verified` only when its rows name an MPN or LCSC number, SHALL stop naming both rows when rows with one MPN state different LCSC numbers, manufacturers or ratings, carry `rationale`, `group` and the Substitutions table, read a missing `libId` from the schematic when there is one, set `noPart` on a pad test point with no MPN or supplier number, and print the stage-3 validator's findings on the result without failing. It SHALL list a missing `group` and SHALL NOT guess one. `parts check` SHALL exit 1 while the manifest is absent or invalid or has any error or gap. `parts render` SHALL rewrite only a BOM.md that differs from the render, backing it up.

#### Scenario: Import keeps the order

- **WHEN** `parts import` runs on a BOM.md with decorated LCSC cells and a grouped `C5-C8` row
- **THEN** the manifest has C5, C6, C7 and C8 as separate entries with normalized LCSC numbers, every supplier CSV has the same order lines, and the note says the carts now count four parts for that row

#### Scenario: Import leaves a manifest stage 3 can use

- **WHEN** a repo with a schematic imports a BOM.md with no Symbol or Group column
- **THEN** each entry's `libId` is the one its symbol has, and the output lists every entry with no `group`

#### Scenario: One MPN, two LCSC numbers

- **WHEN** BOM.md gives R1 and R2 the same MPN and different LCSC numbers
- **THEN** the import exits non-zero naming R1, R2 and both numbers, and writes nothing

#### Scenario: Pad test point

- **WHEN** a version 1 manifest holds `{"ref": "TP1", "package": "1.5mm"}` with no MPN and is upgraded
- **THEN** TP1 is `noPart` and has no gaps

#### Scenario: Ambiguous token is left for the user

- **WHEN** a diode's Value is `5V`
- **THEN** no spec is written and the import notes that it could be `voltage` or `forwardVoltage`

#### Scenario: A refdes is not an LCSC number

- **WHEN** BOM.md has C1525 with no MPN or LCSC number and C2 with LCSC number `C1525`
- **THEN** they are two components, and the JLCPCB file gives C1525 no LCSC number, as before the import

#### Scenario: Nothing to order is not verified

- **WHEN** BOM.md has R1 with no MPN, no LCSC number and no UNVERIFIED flag
- **THEN** R1's component has no `verified`

#### Scenario: Duplicate refdes stops the import

- **WHEN** BOM.md lists R1 in two rows
- **THEN** the import exits non-zero naming both rows and writes nothing

### Requirement: Conditioned ratings

A field of kind conditioned SHALL be written `<value> @ <condition>[, <condition>]`, each condition read by its own kind (a quantity, a percent, a `T1/T2` temperature pair, a waveform enum). A conditioned field without its condition SHALL be an error naming the rewrite. Conditioned values SHALL compare only when every condition is equal.

#### Scenario: Rds(on) without gate voltage

- **WHEN** Q1 is an n-mosfet with `"rdsOn": "45mΩ"`
- **THEN** the error says on-resistance needs its gate voltage, like `"45mΩ @ 4.5V"`, and `--allow-incomplete` does not skip it

### Requirement: Common fields and project requirements

A component MAY carry `tempRange`, `qualifications`, `msl`, `rohs` and `lifecycle`; an entry MAY carry `dnp`; a supplier entry MAY carry `packaging`. The manifest MAY carry a top-level `requirements` (`tempRange`, `qualifications`, `rohs`). When it does, every orderable part SHALL state a `tempRange` containing it (absent: gap; narrower: error), SHALL list every required qualification that applies to its category or a better grade of it (absent: gap; an AEC standard applies only to the kinds of part it covers, and covered parts that none of the required standards reaches SHALL be named in a warning) and SHALL be `rohs: true` when required. Mounting and pad count SHALL NOT be stored, and a chip case the footprint name encodes SHALL NOT be required; they are read from the footprint. A chip case stated in `specs.case` anyway SHALL be compared with the footprint's. A case the footprint does not determine (a tantalum or polymer capacitor's EIA metric case with height code) SHALL be stated in `specs.case`; `check` SHALL compare its EIA size with the footprint's and SHALL NOT compare the height.

#### Scenario: Part narrower than the product

- **WHEN** `requirements.tempRange` is `-40°C..105°C` and U3 states `0°C..70°C`
- **THEN** the error names U3, both ranges and says the part does not cover the product's range

#### Scenario: A part that is not fitted is not asked

- **WHEN** `requirements` asks `-40°C..85°C` and `rohs: true`, and C9 is `"dnp": true` with neither stated
- **THEN** C9 has no requirement gap; were C9 fitted, both would be gaps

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

### Requirement: One part is one component

Two components with equal MPN keys SHALL be an error naming both ids. Entries of one component SHALL have the same primary rating; different ratings SHALL be an error naming both refdes. An alternate named on more than one component, or itself a component, SHALL agree on every rating both state under the same conditions. Differing footprints on one component SHALL be a warning naming both and SHALL NOT block the export. One LCSC number on two components SHALL be an error. The MPN key SHALL be NFKC, trimmed, without internal whitespace and uppercased, and SHALL NOT fold `O`/`0` or `I`/`1` or strip a suffix; keys equal only after such folding SHALL be a warning. Manufacturer names SHALL be compared through one alias table (including acquired brands) and kept as written in output; an unknown manufacturer SHALL NOT be a finding. An alternate from the same canonical manufacturer SHALL NOT satisfy the second-source gap.

#### Scenario: One alternate rated two ways

- **WHEN** two components both name the alternate TDK `ALT1`, one with voltage `25V` and the other with `50V`
- **THEN** the error names both components and the voltage field

#### Scenario: One part on two land patterns

- **WHEN** Q1 and Q2 have one component and the footprints `TO-220-3_Vertical` and `TO-220-3_Horizontal`
- **THEN** `parts check` warns naming both, and the export is written with one JLCPCB line for each footprint

#### Scenario: One MPN written twice

- **WHEN** two components both have MPN `CL21A106KAYNNNE`, used by C5 and by C9
- **THEN** the error names both components, C5 and C9, and says to keep one

#### Scenario: One component, two ratings

- **WHEN** R1 at `10k` and R2 at `22k` name one component
- **THEN** the error names R1, R2 and both values

#### Scenario: One LCSC number, no MPN

- **WHEN** R1 and R2 name two components, both with LCSC number C25804 and at least one without an MPN
- **THEN** the error names both components and the number

#### Scenario: Value and spec disagree

- **WHEN** R1 has value `22k 1%` and its component's `specs.resistance` is `10k`
- **THEN** the error names both

#### Scenario: One part number, two makers

- **WHEN** Q1 is a `2N7002` from `Nexperia` and its alternate is a `2N7002` from `onsemi`
- **THEN** the alternate is accepted and closes the second-source gap

#### Scenario: Acquired brand is the same maker

- **WHEN** U2's manufacturer is `Linear Technology` and its only alternate's is `Analog Devices`
- **THEN** the second-source gap remains, saying the alternate is from the same manufacturer

### Requirement: Manifest agrees with the schematic

With a version 2 manifest and a schematic, `check` SHALL report as drift, per refdes: an entry's `dnp` differing from the symbol's `(dnp …)`; an orderable entry (neither `noPart` nor `dnp`) for a symbol with `(in_bom no)`; a symbol `MPN`, `Manufacturer` or `LCSC` field (with the aliases `manf#`, `MFR`, `LCSC Part #`, `JLCPCB Part #`, any case) differing from the manifest, naming both values and that the manifest is the source; a transistor's `pinMap` differing from its symbol's pin names by number; a finding of the stage-3 pin-to-pad check (`checkPinsAgainstPads`, pins matched by number, with its mechanical, shield, heatsink and exposed-pad exemptions); and a stated passive `specs.case` differing from the footprint name's case. A symbol field that is absent or a placeholder SHALL NOT be reported. When a footprint library is not installed, `check` SHALL say that the part's pads were not checked. The flags SHALL be read as KiCad applies them, a sheet's flag covering every part under it, and every unit of a multi-unit part SHALL be compared. The schematic SHALL be read only. `draft_schematic` SHALL write `(dnp yes)` for a part the manifest marks `"dnp": true`, and `sync` SHALL NOT propose changing the manifest to match a symbol's field.

#### Scenario: Swapped transistor pins

- **WHEN** Q1's component states `"pinMap": "1=S,2=G,3=D"` and its symbol is `Q_NMOS_GSD`
- **THEN** `check` reports drift naming Q1 and pins 1 and 2

#### Scenario: Library missing on a CI runner

- **WHEN** U2's footprint library is not installed and `check` runs
- **THEN** it prints that U2's pads were not checked, naming the library, and the exit code does not change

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

A JSON Schema (draft 2020-12) for version 2 SHALL be generated from the registry and shipped as `schemas/parts-intent.v2.schema.json`; the committed file SHALL equal the generated one, and it SHALL NOT refuse a manifest the validator accepts. `$schema` SHALL be a known manifest key, and an unknown top-level key SHALL be a finding. Every manifest writer SHALL write keys in one fixed order, components by id and entries in natural refdes order; `draft_bom` SHALL NOT rewrite a manifest it was not passed. `parts check --json` and `export bom --json` SHALL carry `manifestSha256`, the SHA-256 of the manifest's RFC 8785 canonical form; BOM.md SHALL NOT.

#### Scenario: Misspelled requirements

- **WHEN** a version 2 manifest has a top-level key `requirments`
- **THEN** it is reported as not a manifest field, and the schema refuses it too

#### Scenario: A change the table does not show

- **WHEN** a component's `msl` is edited and nothing else
- **THEN** BOM.md is still the manifest's render and `check` reports no drift

#### Scenario: Same content, same hash

- **WHEN** a manifest is re-saved with its keys in another order and different whitespace
- **THEN** `manifestSha256` is unchanged
