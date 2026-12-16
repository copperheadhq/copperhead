# part-verification — Delta Spec

## ADDED Requirements

### Requirement: Sources are explicit and credentialed

An online `parts verify` SHALL use a source only when its credentials are set in env vars, or, for the unofficial `lcsc-web` source, when it is explicitly selected. With no usable source, it SHALL exit 2 naming each source and the variables it needs. Every output SHALL name the source of each fact and label `lcsc-web` as unofficial. Mouser, Nexar and JLCPCB website endpoints SHALL NOT be sources.

#### Scenario: No credentials

- **WHEN** `copperhead parts verify` runs with no source credentials set and no `--source lcsc-web`
- **THEN** it exits 2, lists `lcsc`, `jlcpcb` and `digikey` with their env var names, makes no network call and writes nothing

### Requirement: Offline replay

`parts verify --offline` SHALL make no network call, SHALL need no credentials, and SHALL replay the sources named in each record's lookups from the local store. It SHALL reuse each record's recorded `asOf` unless `--as-of` is given.

#### Scenario: Offline replay without credentials

- **WHEN** `parts verify --offline` runs with no source credentials set and the local store holds every cited response
- **THEN** it recomputes every record from the store, exits 0 when no part is CONFLICT, and makes no network call

#### Scenario: Offline recompute is identical

- **WHEN** `parts verify` runs online and then `parts verify --offline` runs against the same local store, manifest and policy
- **THEN** the written records are byte-identical

### Requirement: Exactly one candidate per lookup

A part SHALL be looked up by its supplier part number at the matching source, and otherwise by MPN narrowed by canonical manufacturer. Zero candidates SHALL give reason `not-found` and more than one SHALL give `ambiguous`; neither SHALL pick a candidate. Packaging variants of one product SHALL be one candidate.

#### Scenario: Two makers share an MPN

- **WHEN** a part with no DigiKey number is looked up by MPN and DigiKey returns that MPN from two manufacturers, neither matching the manifest's canonical manufacturer
- **THEN** the part is UNCONFIRMED with reason `not-found` at digikey and no fact is recorded from either product

### Requirement: Facts are mapped, parsed and located

A fact SHALL come only from a source parameter named in that source's versioned mapping table, SHALL be parsed by the manifest's unit parser, and SHALL record the exact source lexeme, the parsed value, the response SHA-256 and a JSON Pointer to the node; a fact read from an array SHALL also record a key selector that resolves to exactly that one node. A value the parser cannot read, a selector matching zero or several nodes, a pre-normalized source value disagreeing with the parse, an unknown lifecycle word, or a response with duplicate object keys SHALL give `unknown`, never a value.

#### Scenario: Source normalization disagrees

- **WHEN** an LCSC response gives `paramValueEn` `"10uF"` and `paramValueEnForSearch` `1.0E-6`
- **THEN** the capacitance fact is unknown with reason `unreadable`

### Requirement: Verdicts and part status

Each field SHALL be compared through the registry comparator (match, mismatch, unknown). A part SHALL be CONFLICT when any field is a mismatch at any source that no current acceptance covers, or lifecycle is obsolete and no current acceptance covers it; VERIFIED when there is no unaccepted mismatch and MPN, manufacturer, package where comparable, and every required spec of its category and discriminator match at one or more sources; UNCONFIRMED otherwise, listing every reason. An accepted mismatch SHALL NOT count as a match. `noPart` entries SHALL be skipped.

#### Scenario: Sources disagree

- **WHEN** jlcpcb reports a rated voltage of 25V and digikey 16V for the same part with a manifest voltage of 25V
- **THEN** the part is CONFLICT, citing the digikey fact

#### Scenario: No spec data is not a pass

- **WHEN** every checked source matches MPN, manufacturer and package but none states the capacitor's dielectric
- **THEN** the part is UNCONFIRMED with reason `not-stated` for `dielectric`

### Requirement: Identity is cross-checked and alternates count

A part looked up by LCSC number whose returned MPN differs from the manifest MPN by key SHALL be CONFLICT. Alternates SHALL be verified the same way as their entry, and an alternate's CONFLICT SHALL make the part CONFLICT.

#### Scenario: LCSC number names another part

- **WHEN** C5's manifest MPN is `CL21A106KAYNNNE` and its LCSC number resolves to `CL21B105KBFNNNE`
- **THEN** C5 is CONFLICT and the output names the field, the source, the returned value and the evidence

### Requirement: Package is compared only where the footprint determines it

Package SHALL be comparable only when the footprint name yields an EIA case by the add-structured-part-specs case derivation; the source's package string SHALL then be parsed to an EIA case through the source's mapping table and compared with it. Otherwise package SHALL be unknown with reason `not-comparable`, SHALL be recorded as a fact, and SHALL NOT be required for VERIFIED.

#### Scenario: An IC is verified without a package vocabulary

- **WHEN** U1's footprint is `Package_QFP:LQFP-48_7x7mm_P0.5mm`, its category `ic` has no required spec, and lcsc returns its MPN by key and its canonical manufacturer with package `LQFP-48`
- **THEN** U1 is VERIFIED, its package verdict is unknown with reason `not-comparable`, and the output shows the source's package string

#### Scenario: A passive in the wrong case is a conflict

- **WHEN** C5's footprint is `Capacitor_SMD:C_0603_1608Metric` and lcsc returns package `0805` for C5's LCSC number
- **THEN** C5 is CONFLICT on `package`, naming the source value `0805` and the footprint case `0603`

### Requirement: Verdicts are a pure function of recorded inputs

Verdicts SHALL depend only on the facts, the resolved component, the policy (`version` and the SHA-256 of the canonical form of the registry rules, unit, manufacturer and mapping tables) and `asOf`. `asOf` SHALL be the run start in RFC 3339 UTC, recorded, and replaceable only by `--as-of`. Retries, rate limiting and timing SHALL NOT affect verdicts. A lifecycle fact older than the policy's lifecycle age at `asOf` SHALL be unknown with reason `stale`.

#### Scenario: Retries do not change a verdict

- **WHEN** a lookup succeeds after two 429 responses and retries, and the same lookup in another run succeeds at once with the same response body
- **THEN** both runs record the same facts and verdicts

### Requirement: Local evidence store

Every final response, including non-2xx, SHALL be stored byte-for-byte as decoded under `.copperhead/evidence/objects/sha256/`, named by its SHA-256, never modified, with an index line recording source, endpoint, redacted URL, request-body hash, status, allowlisted headers, retrieval time and tool version. `.copperhead/evidence/` SHALL be in the generated `.gitignore`. A stored response younger than `--max-age` (default 7 days) for the same request SHALL be reused instead of a call. `--offline` SHALL re-hash every cited object and re-extract every fact at its locator; a missing or changed object SHALL make its facts unknown with reason `evidence-missing` or `evidence-mismatch`.

#### Scenario: Tampered evidence

- **WHEN** one byte of a cited evidence object is changed and `parts verify --offline` runs
- **THEN** every fact citing it becomes unknown with reason `evidence-mismatch` and the part is no longer VERIFIED

### Requirement: The committed verification record

`parts verify` SHALL write `docs/parts.verification.json` (unless `--dry-run`), holding `records` and `acceptances`: one record per checked component and alternate, carrying the input digest, policy, `asOf`, tool version, lookups, facts, per-field verdicts, status and reasons. A source whose terms forbid disclosure (digikey) SHALL commit locators, hashes and verdicts without raw or parsed values. The manifest SHALL NOT be modified by verification.

#### Scenario: DigiKey values stay local

- **WHEN** a part is verified at digikey
- **THEN** its committed facts carry source, field, locator and evidence hash and no `raw` or `value`, and the local store holds the response

### Requirement: One record per component, digested over what was verified

A record SHALL belong to a component, and a ref's status SHALL be its component's. The input digest SHALL cover exactly the resolved fields the verdicts read (category, manufacturer, MPN, specs including one read from `value`, supplier numbers, the case the footprint gives; for an alternate its identity and specs) and nothing else. `parts verify` and `parts accept` SHALL take refs or component ids and name both.

#### Scenario: Editing the rationale leaves the record current

- **WHEN** C5's component is CONFLICT and C5's `rationale` or `group` is then edited
- **THEN** the record is still current, `check` exits 1 and `export bom` refuses

#### Scenario: Changing the value makes the record stale

- **WHEN** R1 was VERIFIED with its resistance read from value `10k` and the value is edited to `22k`
- **THEN** the record is stale and R1 does not count as verified

#### Scenario: Forty capacitors are looked up once

- **WHEN** C1 to C40 share one component and `parts verify` runs against one source
- **THEN** the component is looked up once there and has one record

### Requirement: The record is readable and canonically hashed

The record file SHALL be written pretty-printed with a fixed key order, records in component id order with each alternate after its component, and acceptances in the order added. Its hash SHALL be the SHA-256 of its RFC 8785 canonical form, never of the bytes on disk.

#### Scenario: Re-verifying one part gives a small diff

- **WHEN** `parts verify C5` changes only C5's voltage fact
- **THEN** the file's diff touches only lines inside C5's record, and the file is more than one line

### Requirement: A partial run leaves other parts alone

A run limited by refs or `--source` SHALL leave records of components it did not check byte-identical. `parts verify` SHALL NOT write or remove acceptances.

#### Scenario: A partial run leaves other parts alone

- **WHEN** `parts verify R3` runs against a record file that also holds C5's component, which R3 does not use
- **THEN** C5's record is byte-identical before and after

### Requirement: A partial run merges per source

For a checked component whose input digest is unchanged, it SHALL replace a source's lookups and facts only when it got a final response (2xx or not-found) from that source for the part, SHALL keep the earlier lookups and facts of every other source, and SHALL name the kept sources in its output. For a checked component whose input digest changed, it SHALL keep no earlier lookups or facts and SHALL name the sources dropped. Verdicts and status SHALL be recomputed over the merged facts with the run's `asOf`.

#### Scenario: Rerunning against another source does not clear a conflict

- **WHEN** C5 is CONFLICT because digikey states 16V against the manifest's 25V, and `parts verify C5 --source jlcpcb` runs and jlcpcb states 25V
- **THEN** C5 stays CONFLICT citing the digikey fact, and its record holds both the digikey and the jlcpcb lookups

### Requirement: `parts accept` records a decision

`parts accept <ref> <field> --source <id> --reason <text>` SHALL, offline, append `{component, alternate?, field, source, inputDigest, factDigest, reason, acceptedAt}` to `acceptances` for a current mismatch, or `obsolete` lifecycle, of that field at that source; `factDigest` is the SHA-256 of the canonical `{source, field, raw}` of that fact. It SHALL exit 2 when the reason is empty, when there is no such mismatch or obsolete lifecycle, or when the field is `mpn` or `manufacturer`.

#### Scenario: An identity mismatch cannot be accepted

- **WHEN** `parts accept C5 mpn --source lcsc --reason "close enough"` runs
- **THEN** it exits 2 and writes nothing

### Requirement: Acceptances apply until their fact or input changes

A mismatch or obsolete lifecycle matched by an acceptance with equal input digest and fact digest SHALL be marked accepted, SHALL NOT make the part CONFLICT, and SHALL be listed with its reason by `parts verify`, `check` and `export bom --json`. An acceptance whose input digest or fact digest no longer matches SHALL be reported as lapsed, and the mismatch SHALL count again. For a source that commits `raw`, `check` SHALL recompute the fact digest from the committed `raw`.

#### Scenario: A catalog error is accepted

- **WHEN** C5 is CONFLICT because digikey states 16V against a correct manifest voltage of 25V, and `parts accept C5 voltage --source digikey --reason "datasheet p.3: 25 V"` runs, then `parts verify`
- **THEN** C5 is not CONFLICT, `check` exits 0 listing the accepted mismatch and its reason, and `export bom` writes the CSV

#### Scenario: A changed value reopens the acceptance

- **WHEN** C5's voltage mismatch at digikey was accepted and a later `parts verify` reads 10V from digikey
- **THEN** the acceptance is reported as lapsed and C5 is CONFLICT

#### Scenario: A changed part reopens the acceptance

- **WHEN** C5's voltage mismatch was accepted and its component's `specs.voltage` is then edited and verified again
- **THEN** the acceptance is reported as lapsed and does not cover the new record

#### Scenario: An obsolete part with stock on hand

- **WHEN** U3 is CONFLICT because digikey reports it `Obsolete`, and `parts accept U3 lifecycle --source digikey --reason "500 in stock"` runs, then `parts verify`
- **THEN** U3 is not CONFLICT and `check` lists the accepted lifecycle with its reason

### Requirement: `check` reads the record offline

With `docs/parts.verification.json` present, `check` SHALL, without network: warn for a record whose input digest differs from the current one (stale; the part counts as unverified), saying so when that record was a CONFLICT; recompute verdicts from committed facts and report an error when they differ under the same policy digest, or a warning naming the older policy when the policy differs; and exit 1 for a current record whose computed status is CONFLICT. An accepted mismatch SHALL NOT fail `check`.

#### Scenario: Part edited after verification

- **WHEN** C5 was VERIFIED and its voltage is then edited in the manifest
- **THEN** `check` warns that C5's verification is stale and does not count it as verified

#### Scenario: Hand-edited verdict

- **WHEN** a recorded verdict is changed from mismatch to match by hand under the current policy
- **THEN** `check` exits 1 naming the ref and field

### Requirement: Verdict-only sources are checked by shape

Without the local store, `check` SHALL NOT recompute verdicts from a verdict-only source (digikey). It SHALL check their shape and that each cites a lookup of that source in the same record, SHALL report them as not recomputable, and SHALL NOT treat them as differing.

#### Scenario: DigiKey-only record on a fresh clone

- **WHEN** C5 was VERIFIED at digikey only, and `check` runs on a fresh clone with no local evidence store
- **THEN** `check` exits 0, reports C5's digikey verdicts as not recomputable, and counts C5 as VERIFIED

#### Scenario: Verdict-only verdict without a lookup

- **WHEN** a digikey verdict in C5's record cites no digikey lookup in that record
- **THEN** `check` exits 1 naming C5 and the field

### Requirement: Old records are flagged

`check` and `export bom --json` SHALL warn, naming the ref and the age, for each current record whose `asOf` is older than the policy's lifecycle age relative to the current date. The warning SHALL NOT change any verdict, status or exit code.

#### Scenario: A record from long ago

- **WHEN** C5's record was VERIFIED with `asOf` 2026-12-01, the lifecycle age is 30 days, and `check` runs on 2027-03-01
- **THEN** `check` warns that C5's verification is 90 days old and suggests `parts verify C5`, and its exit code is unchanged

### Requirement: Status is recomputed, never trusted

`check`, `export bom` and `parts verify` SHALL compute each record's `status` and `reasons` from its verdicts and the acceptances by the part-status rule, alternates included, and SHALL gate only on the computed status. A recorded `status` or `reasons` that differs from the computed one SHALL be an error naming the ref, the recorded value and the computed value, whatever the policy digest.

#### Scenario: Status edited by hand

- **WHEN** C5's recorded verdicts contain a voltage mismatch at digikey with no acceptance and its `status` is edited from CONFLICT to VERIFIED
- **THEN** `check` exits 1 naming C5, the recorded VERIFIED and the computed CONFLICT, and `export bom` refuses naming C5

#### Scenario: An alternate's conflict is not hidden

- **WHEN** C5's own record recomputes to VERIFIED, its alternate's record holds an unaccepted mismatch, and both records say VERIFIED
- **THEN** `check` reports the stored status as wrong and exits 1, because the alternate's CONFLICT makes C5 CONFLICT
