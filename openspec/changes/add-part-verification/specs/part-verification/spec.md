# part-verification — Delta Spec

## ADDED Requirements

### Requirement: Sources are explicit and credentialed

An online `parts verify` SHALL use a source only when its credentials are set in env vars, or, for the unofficial `lcsc-web` source, when it is explicitly selected. With no usable source and no web check asked for, it SHALL exit 2 naming each source and the variables it needs, and naming `--web` as the keyless option. `web` SHALL NOT count as a supplier source. Every output SHALL name the source of each fact and label `lcsc-web` as unofficial. Mouser, Nexar and JLCPCB website endpoints SHALL NOT be sources.

#### Scenario: No credentials

- **WHEN** `copperhead parts verify` runs with no source credentials set and no `--source lcsc-web`
- **THEN** it exits 2, lists `lcsc`, `jlcpcb` and `digikey` with their env var names, names `--web` and whether the configured provider can search, makes no network call and writes nothing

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

### Requirement: The web check is opt-in

`parts verify` SHALL run the keyless web check only with `--web` or when `verify.web` is `"fallback"` (and no supplier source is usable) or `"always"`; the default SHALL be `"off"`. It SHALL run the finder only for selected parts whose current computed status is not VERIFIED. `--offline --web` SHALL be a usage error. With `--web` and a provider that has no search and no configured search provider, it SHALL exit 2 saying so.

#### Scenario: Keyless run with the web check

- **WHEN** `parts verify --web` runs with no supplier credentials set and the `anthropic` provider configured
- **THEN** it runs the finder for each selected part, records web lookups and facts, and makes no call to a supplier API

#### Scenario: Fallback from config

- **WHEN** `verify.web` is `"fallback"`, no supplier credentials are set, and `parts verify` runs without `--web`
- **THEN** it runs the web check as if `--web` had been given, and prints which provider searches

#### Scenario: Already verified parts are not searched

- **WHEN** `parts verify --web` runs with jlcpcb credentials set, and jlcpcb verifies R1 but leaves C5 UNCONFIRMED
- **THEN** the finder runs for C5 and not for R1

#### Scenario: No search available

- **WHEN** `parts verify --web` runs with the `cursor` provider and no search provider configured
- **THEN** it exits 2 naming the providers that can search, and writes nothing

### Requirement: The finder proposes pages and nothing else

The finder SHALL be an LLM session per part, separate from any agent loop conversation, with none of copperhead's tools and only the provider's own search. Its input SHALL be the part's category, MPN, canonical manufacturer, supplier numbers, and the fields wanted with their label hints, and SHALL NOT include any spec value from the manifest or any other repo content. Its output SHALL be validated against a schema of page URLs (`{pages: [url, ...]}`, at most 8 per part); output failing the schema after one correction turn SHALL make every field of that part `unknown` with reason `finder-invalid`. No value, quote, verdict or status from the finder SHALL be accepted. A finder that cannot run at all (no login, a usage limit, an unavailable model or service) SHALL NOT be recorded as an answer: when no part was checked yet the run SHALL exit 2 and leave the record unchanged, and otherwise it SHALL record the parts already checked and leave the rest UNCONFIRMED with reason `quota`.

#### Scenario: The finder is blind to the expected value

- **WHEN** the finder runs for C5, whose manifest voltage is 25V
- **THEN** its input names `voltage` and its label hints and contains neither `25V` nor any other spec value of C5

#### Scenario: The usage limit is reached part way

- **WHEN** the provider reports its usage limit while the finder works on the second of three parts
- **THEN** the first part's record is written, the other two are UNCONFIRMED with reason `quota`, no `finder-invalid` is recorded, and the finder is not asked about the third

#### Scenario: Invalid finder output

- **WHEN** the finder returns an answer with an unknown key twice in a row for C5
- **THEN** every web field of C5 is unknown with reason `finder-invalid` and no web fact is recorded for C5

### Requirement: The checker reads and proves every field itself

For every proposed page and wanted field the checker SHALL, in order: apply the URL policy (HTTPS, no user info, length, denylist, allowlist), obey the host's `robots.txt`, fetch through the `web-evidence` profile and store the bytes, extract text with a versioned extractor, require the manifest MPN by MPN key in the text (else `not-this-part`), find a row that states the field under a label from the web label table in a part of the page that is about this part (else `not-stated`), take the row's own text as the quote, require exactly one value of the field's dimension in it, require one distinct value for the field on the whole page (else `ambiguous`), and compare through the registry comparator. A web identity verdict SHALL never be a mismatch. The web SHALL NOT give a lifecycle fact. A row under a heading of other products, or after a line naming another part, SHALL NOT be read as this part's. The extractor, the row rules and the label tables SHALL be part of the policy digest.

#### Scenario: A specification table with separate cells

- **WHEN** a page naming C5's MPN has a table row whose cells are `Voltage Rating` and `25V`
- **THEN** the voltage matches, with the quote `Voltage Rating 25V`

#### Scenario: Another product's row on the same page

- **WHEN** a page naming C5's MPN states no tolerance for it, and lists `Tolerance` `±20%` under "Similar products"
- **THEN** the tolerance is unknown with reason `not-stated`, not a mismatch

#### Scenario: A page about another part

- **WHEN** a proposed page's text does not contain C5's MPN under the MPN key
- **THEN** every field asked of that page is unknown with reason `not-this-part`

#### Scenario: A family datasheet

- **WHEN** a proposed page names C5's MPN and lists rated voltages of 10V, 16V and 25V
- **THEN** the voltage fact from that page is unknown with reason `ambiguous`

#### Scenario: robots.txt disallows the page

- **WHEN** a proposed URL's host disallows its path for copperhead's user agent in `robots.txt`
- **THEN** the page is not fetched and its fields are unknown with reason `robots-disallowed`

### Requirement: Web verdicts are advisory

Web verdicts SHALL NOT count toward VERIFIED or CONFLICT; a part checked only on the web SHALL be UNCONFIRMED with reason `web-only`. Each record with a web lookup SHALL carry a computed web result: `WEB-MISMATCH` when any web verdict is an unaccepted mismatch, `WEB-MATCH` when MPN, manufacturer, package where comparable, and every required spec match on the web with no mismatch, `WEB-PARTIAL` otherwise. `parts verify` SHALL exit 1 on a `WEB-MISMATCH`. The web result SHALL be recomputed, never trusted, like the status.

#### Scenario: Every page agrees

- **WHEN** a web-only run matches C5's MPN, manufacturer and every required spec on two pages
- **THEN** C5 is UNCONFIRMED with reason `web-only`, its web result is `WEB-MATCH`, and the output lists each URL and quote

#### Scenario: A page disagrees

- **WHEN** a web-only run proves the quote `Rated Voltage 16V` on a page naming C5's MPN, against a manifest voltage of 25V
- **THEN** C5's web result is `WEB-MISMATCH`, its status is not CONFLICT, and `parts verify` exits 1 naming the URL and quote

### Requirement: Web proof is committed

A web lookup SHALL record the URL, the fields read from it, the finder's provider and model, the evidence hash, the status, the retrieval time and the final URL; a web fact SHALL carry a `text-quote` locator with the URL, extractor name and version, normalized quote and offset, and the value lexeme as `raw`. With `verify.web.commitQuotes: false`, web facts SHALL omit `quote`, `raw` and `value` and be checked by shape. The page bytes SHALL stay in the local store and SHALL NOT be committed.

#### Scenario: A reviewer sees the proof

- **WHEN** C5's voltage matches on the web
- **THEN** C5's committed record holds the URL and the quote that states the voltage, and `.copperhead/evidence/` holds the page bytes

### Requirement: Web evidence replays and cannot be cleared by asking again

`--offline` SHALL recompute web verdicts from the stored pages with the recorded extractor and make no LLM or network call. For a checked component with an unchanged input digest, an online web run SHALL re-fetch every recorded URL before running the finder, SHALL replace a URL's facts only from its re-fetch, SHALL keep the facts of a URL it could not re-fetch and name it, and SHALL add the new pages the finder names. At most 8 URLs per part SHALL be kept, dropping the oldest matching facts first and never a mismatch.

#### Scenario: Offline replay of web evidence

- **WHEN** `parts verify --web` runs and then `parts verify --offline` runs with no provider configured
- **THEN** the written records are byte-identical and no LLM or network call is made

#### Scenario: Rerunning the finder keeps a mismatch

- **WHEN** C5 is `WEB-MISMATCH` from page A, and `parts verify C5 --web` runs again and the finder proposes only page B, which matches
- **THEN** page A is re-fetched, still states 16V, and C5 stays `WEB-MISMATCH` citing page A

#### Scenario: The page itself changed

- **WHEN** C5 is `WEB-MISMATCH` from page A, and on the next web run page A no longer contains the quote
- **THEN** page A's fact is dropped, the output says the page changed, and C5 is no longer `WEB-MISMATCH` on page A's word

### Requirement: Web mismatches are accepted per page

`parts accept <ref> <field> --source web --url <url> --reason <text>` SHALL record an acceptance whose fact digest covers `{source, field, raw, url}`. It SHALL exit 2 without `--url` for `--source web`, or when that URL has no current web mismatch for the field.

#### Scenario: A distributor typo is accepted

- **WHEN** C5 is `WEB-MISMATCH` from page A and `parts accept C5 voltage --source web --url <page A> --reason "datasheet p.3: 25 V"` runs, then `parts verify --offline`
- **THEN** C5 is not `WEB-MISMATCH`, and a mismatch on another page with the same value is still reported

### Requirement: `check` warns on a web mismatch

`check` SHALL report a current `WEB-MISMATCH` as a warning naming the ref, field, URL and quote, and SHALL NOT fail on it. It SHALL recompute web verdicts from committed `raw` and report an error for a web verdict that differs under the same policy digest.

#### Scenario: Web mismatch in check

- **WHEN** C5's current record is `WEB-MISMATCH` and has no CONFLICT
- **THEN** `check` exits 0 and warns naming C5, the field, the URL and the quote

#### Scenario: A web verdict edited by hand

- **WHEN** C5's web verdict is changed from mismatch to match by hand under the current policy
- **THEN** `check` exits 1 naming C5 and the field
