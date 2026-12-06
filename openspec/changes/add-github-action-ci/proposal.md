# add-github-action-ci: Proposal

## Why

`openspec/specs/SPEC.md` (§8, Phase 3) defines a CI integration: a GitHub Action running `copperhead check` (ERC + DRC + drift) with a status badge so hardware repositories get a green check like software. Copperhead tests its own codebase in `.github/workflows/ci.yml`, but publishes no composite `action.yml` or reusable workflow for external KiCad repositories. External projects currently have to copy KiCad PPA/architecture-variant workarounds, `fp-lib-table` seeding, `copperhead` installation, and `check --json` summary formatting by hand.

## What Changes

- Publish a root composite GitHub Action (`action.yml`) for external KiCad repositories.
- Publish a reusable `workflow_call` wrapper (`.github/workflows/check-reusable.yml`).
- Add a zero-dependency Node ESM runner (`scripts/github-action-check.mjs`) that invokes `copperhead --json --repo <repo-path> check`, writes `$GITHUB_OUTPUT` fields, writes a Markdown report to `$GITHUB_STEP_SUMMARY`, saves the raw JSON report, and propagates exit codes.
- Document workflow setup, inputs/outputs, and README status badge usage in `README.md` and `docs/src/content/docs/workflows/verify-and-sync.md`.
- Update `openspec/specs/SPEC.md` (§3 `copperhead check` cross-reference and AC-2.7) and `.github/labeler.yml`.

## Capabilities

### New Capabilities

- `github-action-ci`: composite `action.yml`, reusable `check-reusable.yml`, `$GITHUB_OUTPUT` and `$GITHUB_STEP_SUMMARY` reporting over `copperhead --json check`, and badge documentation.

## Impact

- **CI / Packaging**: `action.yml`, `.github/workflows/check-reusable.yml`, `scripts/github-action-check.mjs`, `.github/labeler.yml`.
- **Docs & Specs**: `README.md`, `docs/src/content/docs/workflows/verify-and-sync.md`, `openspec/specs/SPEC.md`.
- **Tests**: `test/github-action.test.ts` (offline unit and stubbed-CLI integration tests).
- **Unchanged contracts**: `src/commands/check.ts` and `src/cli.ts` remain untouched; `check` stays deterministic, LLM-free, and network-free.
