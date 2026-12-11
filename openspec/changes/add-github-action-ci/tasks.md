# Tasks: add-github-action-ci

## 1. Composite action and runner

- [x] 1.1 Add root `action.yml` setting up Node.js, KiCad + `kicad-footprints`, `$HOME/.config/kicad/<ver>/fp-lib-table`, and `copperhead`, passing inputs via `env:`
- [x] 1.2 Add zero-dependency `scripts/github-action-check.mjs` running `copperhead --json --repo <path> check` with file-backed stdout capture, writing `$GITHUB_OUTPUT`, writing `$GITHUB_STEP_SUMMARY` (with 64 KiB capped violation details and spawn-error notes), and propagating exit codes
- [x] 1.3 Add `.github/workflows/check-reusable.yml` `workflow_call` wrapper and update `.github/labeler.yml`

## 2. Tests, docs, and specs

- [x] 2.1 Add offline unit and stubbed-CLI integration tests in `test/github-action.test.ts`
- [x] 2.2 Document GitHub Action workflow, inputs/outputs, and README badge usage in `README.md` and `docs/src/content/docs/workflows/verify-and-sync.md`
- [x] 2.3 Update `openspec/specs/SPEC.md` (§3 and AC-2.7) and add `openspec/changes/add-github-action-ci/` artifacts
