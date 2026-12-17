# cli-surface — Delta Spec

## ADDED Requirements

### Requirement: `parts verify` and `parts evidence gc`

The CLI SHALL provide `parts verify [refs…] [--source <id>…] [--offline] [--web] [--web-limit <n>] [--as-of <date>] [--max-age <days>] [--strict] [--dry-run]` honouring the global `--json`, and `parts evidence gc`. `parts verify` SHALL exit 0 when no checked part is CONFLICT or `WEB-MISMATCH` (and, with `--strict`, none is UNCONFIRMED), 1 otherwise, and 2 on a usage or configuration error; it SHALL make no LLM call unless the web check runs, and then only the finder's. `--offline` SHALL make no network call. `parts evidence gc` SHALL delete only evidence objects that no index line or record references.

#### Scenario: Strict fails on unconfirmed

- **WHEN** `parts verify --strict` finds one UNCONFIRMED part and no CONFLICT
- **THEN** it exits 1; without `--strict` it exits 0

#### Scenario: Quota is resumable

- **WHEN** a source's daily quota runs out partway through a run
- **THEN** the remaining parts are UNCONFIRMED with reason `quota`, the run exits 0 without `--strict`, and a later run reuses the stored responses and continues

#### Scenario: Offline and web together

- **WHEN** `parts verify --offline --web` runs
- **THEN** it exits 2 and makes no network or LLM call

#### Scenario: Web limit

- **WHEN** `parts verify --web --web-limit 2` runs with five parts to search
- **THEN** the finder runs for two parts, the other three are UNCONFIRMED with reason `quota`, and a later run continues

### Requirement: `parts accept`

The CLI SHALL provide `parts accept <ref> <field> --source <id> [--url <url>] --reason <text>`, with `--url` required when the source is `web`. It SHALL make no network or LLM call, SHALL exit 0 when it records the acceptance, and SHALL exit 2 on a usage error or an acceptance it refuses.

#### Scenario: Missing reason

- **WHEN** `parts accept C5 voltage --source digikey` runs without `--reason`
- **THEN** it exits 2 and writes nothing
