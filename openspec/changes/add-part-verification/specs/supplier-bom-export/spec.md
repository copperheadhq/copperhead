# supplier-bom-export — Delta Spec

## ADDED Requirements

### Requirement: A recorded conflict refuses the export

`export bom` SHALL read `docs/parts.verification.json` when present, without network, and SHALL refuse while any part has a current (entry digest unchanged) record with status CONFLICT, whatever the flags, naming the part, field, source and source value. UNCONFIRMED, stale or missing records SHALL NOT change the export. `--json` SHALL carry each part's verification status and `asOf`.

#### Scenario: Conflict blocks even with allow-incomplete

- **WHEN** C5 has a current CONFLICT record and `export bom --supplier jlcpcb --allow-incomplete` runs
- **THEN** it exits non-zero naming C5 and writes no CSV
