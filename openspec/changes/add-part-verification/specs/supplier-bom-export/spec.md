# supplier-bom-export — Delta Spec

## ADDED Requirements

### Requirement: A recorded conflict refuses the export

`export bom` SHALL read `docs/parts.verification.json` when present, without network, and SHALL refuse while any part has a current (input digest unchanged) record whose status, computed from its verdicts and the acceptances (never the stored `status`), is CONFLICT, whatever the flags, naming the part, field, source and source value. UNCONFIRMED, stale or missing records SHALL NOT change the export; a current VERIFIED one does, as below. `--json` SHALL carry each part's verification status and `asOf`.

#### Scenario: Conflict blocks even with allow-incomplete

- **WHEN** C5 has a current CONFLICT record and `export bom --supplier jlcpcb --allow-incomplete` runs
- **THEN** it exits non-zero naming C5 and writes no CSV

### Requirement: A verified record counts as verified

`export bom` SHALL include a row without `--include-unverified` when its component has `"verified": true` or a current record whose computed status is VERIFIED, and SHALL name the rows included on the record alone. Verification SHALL NOT change the manifest or the BOM.md render.

#### Scenario: Confirmed by the catalog

- **WHEN** R1's component has `"verified": false` and a current VERIFIED record, and `export bom --supplier jlcpcb` runs
- **THEN** R1 is in the CSV and the output says it was included on its verification record

#### Scenario: Stale record

- **WHEN** R1's component has `"verified": false` and its VERIFIED record is stale
- **THEN** R1 is left out as unverified

### Requirement: An accepted mismatch does not refuse the export

A mismatch covered by a current acceptance SHALL NOT refuse the export, and `--json` SHALL list it with its reason.

#### Scenario: An accepted mismatch does not block

- **WHEN** C5's only mismatch is a digikey voltage covered by a current acceptance and `export bom --supplier jlcpcb` runs
- **THEN** it writes the CSV and `--json` lists C5's accepted mismatch with its reason

### Requirement: A web mismatch refuses the export and a web match does not verify

`export bom` SHALL refuse while any part has a current record whose computed web result is `WEB-MISMATCH` not covered by an acceptance, whatever the flags, naming the part, field, URL and quote. A `WEB-MATCH` SHALL NOT count as verified. For each part left out as unverified, the output SHALL list its web URLs and quotes.

#### Scenario: A web mismatch blocks the order

- **WHEN** C5 has a current, unaccepted `WEB-MISMATCH` and `export bom --supplier jlcpcb --include-unverified` runs
- **THEN** it exits non-zero naming C5, the URL and the quote, and writes no CSV

#### Scenario: A web match is not enough

- **WHEN** R1's component has `"verified": false` and its only record is `WEB-MATCH`, and `export bom --supplier jlcpcb` runs
- **THEN** R1 is left out as unverified and the output lists R1's URLs and quotes for review
