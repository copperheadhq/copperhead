# github-action-ci — Spec

## ADDED Requirements

### Requirement: Composite GitHub Action and reusable workflow for KiCad repos
Copperhead SHALL publish a root `action.yml` composite action and `.github/workflows/check-reusable.yml` reusable workflow that configure Node.js, KiCad, `$HOME/.config/kicad/<ver>/fp-lib-table`, and `copperhead`, then run `copperhead --json check` without LLM calls or API keys.

#### Scenario: Hardware repository runs the action on a clean board
- **WHEN** a workflow invokes `action.yml` against a KiCad repository whose ERC, DRC, drift, constraints, and OpenSpec checks pass
- **THEN** the action writes `ok=true` and per-check outputs to `$GITHUB_OUTPUT`, appends a Markdown summary table to `$GITHUB_STEP_SUMMARY`, saves the raw JSON report to `result-json`, and exits `0`

#### Scenario: Hardware repository has ERC, DRC, drift, or preflight failures
- **WHEN** `copperhead --json check` fails or exits non-zero without valid JSON (e.g. `kicad-cli` missing)
- **THEN** the action sets `ok=false` in `$GITHUB_OUTPUT`, writes an actionable failure or error summary to `$GITHUB_STEP_SUMMARY`, and exits non-zero
