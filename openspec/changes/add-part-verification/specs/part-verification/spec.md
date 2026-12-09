# part-verification — Delta Spec

## ADDED Requirements

### Requirement: Sources are explicit and credentialed

`parts verify` SHALL use a source only when its credentials are set in env vars, or, for the unofficial `lcsc-web` source, when it is explicitly selected. With no usable source it SHALL exit 2 naming each source and the variables it needs. Every output SHALL name the source of each fact and label `lcsc-web` as unofficial. Mouser, Nexar and JLCPCB website endpoints SHALL NOT be sources.

#### Scenario: No credentials

- **WHEN** `copperhead parts verify` runs with no source credentials set and no `--source lcsc-web`
- **THEN** it exits 2, lists `lcsc`, `jlcpcb` and `digikey` with their env var names, makes no network call and writes nothing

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

Each field SHALL be compared through the registry comparator (match, mismatch, unknown). A part SHALL be CONFLICT when any field is a mismatch at any source or lifecycle is obsolete; VERIFIED when there is no mismatch and MPN, manufacturer, package and every required spec of its category and discriminator match at one or more sources; UNCONFIRMED otherwise, listing every reason. A part looked up by LCSC number whose returned MPN differs from the manifest MPN by key SHALL be CONFLICT. Alternates SHALL be verified the same way, and an alternate's CONFLICT SHALL make the part CONFLICT. `noPart` entries SHALL be skipped.

#### Scenario: LCSC number names another part

- **WHEN** C5's manifest MPN is `CL21A106KAYNNNE` and its LCSC number resolves to `CL21B105KBFNNNE`
- **THEN** C5 is CONFLICT and the output names the field, the source, the returned value and the evidence

#### Scenario: Sources disagree

- **WHEN** jlcpcb reports a rated voltage of 25V and digikey 16V for the same part with a manifest voltage of 25V
- **THEN** the part is CONFLICT, citing the digikey fact

#### Scenario: No spec data is not a pass

- **WHEN** every checked source matches MPN, manufacturer and package but none states the capacitor's dielectric
- **THEN** the part is UNCONFIRMED with reason `not-stated` for `dielectric`

### Requirement: Verdicts are a pure function of recorded inputs

Verdicts SHALL depend only on the facts, the manifest entry, the policy (`version` and the SHA-256 of the canonical form of the registry rules, unit, manufacturer and mapping tables) and `asOf`. `asOf` SHALL be the run start in RFC 3339 UTC, recorded, and replaceable only by `--as-of`. Retries, rate limiting and timing SHALL NOT affect verdicts. A lifecycle fact older than the policy's lifecycle age at `asOf` SHALL be unknown with reason `stale`.

#### Scenario: Offline recompute is identical

- **WHEN** `parts verify` runs online and then `parts verify --offline` runs against the same local store, manifest and policy
- **THEN** the written records are byte-identical

### Requirement: Local evidence store

Every final response, including non-2xx, SHALL be stored byte-for-byte as decoded under `.copperhead/evidence/objects/sha256/`, named by its SHA-256, never modified, with an index line recording source, endpoint, redacted URL, request-body hash, status, allowlisted headers, retrieval time and tool version. `.copperhead/evidence/` SHALL be in the generated `.gitignore`. A stored response younger than `--max-age` (default 7 days) for the same request SHALL be reused instead of a call. `--offline` SHALL re-hash every cited object and re-extract every fact at its locator; a missing or changed object SHALL make its facts unknown with reason `evidence-missing` or `evidence-mismatch`.

#### Scenario: Tampered evidence

- **WHEN** one byte of a cited evidence object is changed and `parts verify --offline` runs
- **THEN** every fact citing it becomes unknown with reason `evidence-mismatch` and the part is no longer VERIFIED

### Requirement: The committed verification record

`parts verify` SHALL write `docs/parts.verification.json` in RFC 8785 canonical form (unless `--dry-run`), one record per checked entry and alternate, carrying the entry digest, policy, `asOf`, tool version, lookups, facts, per-field verdicts, status and reasons. A source whose terms forbid disclosure (digikey) SHALL commit locators, hashes and verdicts without raw or parsed values. The manifest SHALL NOT be modified by verification.

#### Scenario: DigiKey values stay local

- **WHEN** a part is verified at digikey
- **THEN** its committed facts carry source, field, locator and evidence hash and no `raw` or `value`, and the local store holds the response

### Requirement: `check` reads the record offline

With `docs/parts.verification.json` present, `check` SHALL, without network: warn for a record whose entry digest differs from the current entry (stale; the part counts as unverified); recompute verdicts from committed facts and report an error when they differ under the same policy digest, or a warning naming the older policy when the policy differs; and exit 1 for a current record with status CONFLICT.

#### Scenario: Part edited after verification

- **WHEN** C5 was VERIFIED and its voltage is then edited in the manifest
- **THEN** `check` warns that C5's verification is stale and does not count it as verified

#### Scenario: Hand-edited verdict

- **WHEN** a recorded verdict is changed from mismatch to match by hand under the current policy
- **THEN** `check` exits 1 naming the ref and field
