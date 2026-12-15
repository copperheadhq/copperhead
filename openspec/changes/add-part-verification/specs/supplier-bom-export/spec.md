# supplier-bom-export — Delta Spec

## ADDED Requirements

### Requirement: A recorded conflict refuses the export

`export bom` SHALL read `docs/parts.verification.json` when present, without network, and SHALL refuse while any part has a current (entry digest unchanged) record whose status, computed from its verdicts and the acceptances (never the stored `status`), is CONFLICT, whatever the flags, naming the part, field, source and source value. UNCONFIRMED, stale or missing records SHALL NOT change the export. `--json` SHALL carry each part's verification status and `asOf`.

#### Scenario: Conflict blocks even with allow-incomplete

- **WHEN** C5 has a current CONFLICT record and `export bom --supplier jlcpcb --allow-incomplete` runs
- **THEN** it exits non-zero naming C5 and writes no CSV

### Requirement: An accepted mismatch does not refuse the export

A mismatch covered by a current acceptance SHALL NOT refuse the export, and `--json` SHALL list it with its reason.

#### Scenario: An accepted mismatch does not block

- **WHEN** C5's only mismatch is a digikey voltage covered by a current acceptance and `export bom --supplier jlcpcb` runs
- **THEN** it writes the CSV and `--json` lists C5's accepted mismatch with its reason
