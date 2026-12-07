# github-action-ci — Spec

## ADDED Requirements

### Requirement: Composite GitHub Action and reusable workflow for KiCad repos
Copperhead SHALL publish a root `action.yml` composite action and `.github/workflows/check-reusable.yml` reusable workflow that configure Node.js, KiCad, `$HOME/.config/kicad/<ver>/fp-lib-table`, `copperhead`, and `@fission-ai/openspec` (when `openspec/config.yaml` is present or requested), then run `copperhead --json check` without LLM calls or API keys.

#### Scenario: Hardware repository runs the action on a clean board
- **WHEN** a workflow invokes `action.yml` against an initialized KiCad repository (`.copperhead/config.json` present) whose ERC, DRC, drift, constraints, and OpenSpec checks pass
- **THEN** the action writes `ok=true` and per-check outputs to `$GITHUB_OUTPUT`, appends a Markdown summary table to `$GITHUB_STEP_SUMMARY`, saves the raw JSON report to a unique `result-json` file path, and exits `0`

#### Scenario: Hardware repository has missing config, skipped hardware, or check failures
- **WHEN** `.copperhead/config.json` is missing, both ERC and DRC are skipped while `require-hardware` is `true`, or `copperhead --json check` fails or exits non-zero
- **THEN** the action sets `ok=false` in `$GITHUB_OUTPUT`, appends an actionable failure or error summary to `$GITHUB_STEP_SUMMARY` (including collapsible `copperhead check` violation details capped at 64 KiB with a pointer to the job log when ERC or DRC fails, or a note when detail capture fails to spawn), and exits non-zero

#### Scenario: Large advisory legibility output or pinned reusable workflow
- **WHEN** `copperhead --json check` emits a passing JSON payload exceeding 1 MiB and exits immediately via `process.exit(0)`, or a caller pins `check-reusable.yml@<tag-or-sha>` with `with: action-ref`
- **THEN** file-backed stdout capture preserves the complete JSON report so the runner parses it and exits `0` without pipe truncation, and the reusable workflow checks out the pinned action ref rather than `main`
