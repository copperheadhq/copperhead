# add-github-action-ci: Design

## Context

`copperhead check --json` (AC-2) emits a stable JSON `CheckResult` covering ERC, DRC (with unrouted/intrinsic/pour-fill findings), doc drift, OpenSpec validation, constraint checks, and advisory legibility scoring. On Ubuntu GitHub Actions runners, headless `kicad-cli` requires `kicad` + `kicad-footprints` (with `APT::Architecture-Variants=amd64` on `amd64` runners for KiCad 10 PPA) and a seeded `$HOME/.config/kicad/<ver>/fp-lib-table` so stock footprint links resolve cleanly.

## Decisions

- **D1: Composite `action.yml` plus a `workflow_call` wrapper.** A root `action.yml` lets hardware repos compose `copperhead` into existing jobs (e.g., alongside Gerber/BOM artifact uploads) while `.github/workflows/check-reusable.yml` gives repos a single-stanza workflow option.
- **D2: Zero-dependency `.mjs` helper in `scripts/github-action-check.mjs`.** Composite actions run from `${{ github.action_path }}` without `npm install` of the action's own `node_modules`. Using Node built-ins only lets `action.yml` parse `CheckResult`, write `$GITHUB_OUTPUT`, and format `$GITHUB_STEP_SUMMARY` cleanly on Node >= 20, and lets Vitest import and test the module directly offline.
- **D3: Shell-injection-safe input passing.** All `${{ inputs.* }}` values in `action.yml` are passed via step `env:` variables or `with:` inputs rather than interpolated into `run:` shell text.
- **D4: Consume `copperhead --json check` without altering CLI output.** Keeping `src/commands/check.ts` untouched guarantees AC-2 parity and avoids GitHub-specific coupling in the CLI. The runner captures stdout to a temporary file under `RUNNER_TEMP` (`stdio: ['ignore', fd, 'pipe']`, removing the temp file after reading) rather than a pipe so large advisory `legibility.findings` payloads are written synchronously and never truncated when `copperhead` calls `process.exit()`. On ERC or DRC failure only, it invokes `copperhead check` once without `--json` (also file-backed) to attach human-readable rule/symbol details to `stderr` (job log) and a collapsible summary block capped at 64 KiB on a line break so the step summary stays under GitHub's 1 MiB limit, or notes in the summary if the details run fails to spawn.
- **D5: Prevent false-green badges and multi-board report collisions.** By default (`require-hardware: true`), the action requires `.copperhead/config.json` and fails if both ERC and DRC were skipped; `@fission-ai/openspec` is installed automatically when `openspec/config.yaml` exists (`install-openspec: auto`); each invocation writes its `result-json` report to a unique filename under `RUNNER_TEMP`; and `check-reusable.yml` documents pairing `@<tag or sha>` with `with: action-ref`.

## Risks / Trade-offs

- [Ubuntu runner image or PPA changes] -> The KiCad setup mirrors `.github/workflows/ci.yml` and verifies `kicad-cli --version` against the requested major version, failing fast with an actionable error. `install-kicad: false` provides an escape hatch for custom containers or self-hosted runners.
