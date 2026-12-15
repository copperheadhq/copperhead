---
title: Verify and sync
description: Keep the KiCad files, the design docs, and the constraint registry agreeing, in CI and at commit time.
sidebar:
  order: 3
---

A copperhead repo is healthy when the KiCad files, the design docs, and the constraint registry all agree. Two commands police that: `check` detects disagreement, `sync` resolves it.

## `check`: detect, deterministically

`check` (alias `verify`) runs ERC, DRC, doc-drift detection, constraint checks, and spec validation. It makes **no LLM calls and no network requests**, which is a contract, not a tendency: this is what makes it safe to run in CI and in a pre-commit hook.

```bash
copperhead check
```

It exits 0 when everything agrees and 1 when it does not. Drift is reported in the form "this doc claims X but the actual value is Y".

`init` installs a pre-commit hook that runs it, so hand edits that desync the docs, the constraint registry, or the schematic fail at commit time. In CI, add the same command as a step (or use the [GitHub Action](#github-actions-ci-and-badge) below); with `--json` it prints a result object with per-check detail.

The hook runs `copperhead` from the PATH. When the PATH git gives hooks has none (an `npx` run, a source checkout, a Node version manager your git client does not load), it runs the copperhead that ran `init`. If it finds neither, it refuses the commit and says how to fix that: install copperhead on the PATH, or re-run `init` with the copperhead you use now to point the hook at it.

To inspect a single part, net, or pin without running the whole gate, use [`copperhead explain`](/reference/cli/#copperhead-explain):

```bash
copperhead explain U1
copperhead explain KEY_DAH
```

## GitHub Actions CI and badge

Hardware repositories can run `copperhead check` on every push and pull request using Copperhead's composite GitHub Action (`action.yml`). Before enabling CI, run `copperhead init` and commit `.copperhead/config.json` (by default, `require-hardware: true` fails the check if `.copperhead/config.json` is missing or if both ERC and DRC are skipped, preventing unchecked repos from getting green badges). The action installs KiCad and the stock footprint libraries, seeds `$HOME/.config/kicad/<ver>/fp-lib-table` so `kicad-cli` resolves footprint links headlessly, installs `copperhead` (plus `@fission-ai/openspec` automatically when `openspec/config.yaml` is present), runs `copperhead --json check`, exports step outputs, writes a unique JSON report per invocation, and posts a Markdown summary to `$GITHUB_STEP_SUMMARY`.

Create `.github/workflows/copperhead.yml` in your hardware repository:

```yaml
name: Hardware CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: copperheadhq/copperhead@main
```

If you prefer a single reusable workflow call (which checks out your repo and runs the action in its own job):

```yaml
name: Hardware CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  check:
    uses: copperheadhq/copperhead/.github/workflows/check-reusable.yml@main
```

By default, `check-reusable.yml` checks out the composite action helper from `action-ref: main` (because GitHub's `github` context inside a called workflow reflects the caller repository, not the reusable workflow's own ref). If you pin `check-reusable.yml@<tag or sha>`, pass `action-ref` with the same ref so `action.yml` and its runner script are pinned alongside the workflow:

```yaml
jobs:
  check:
    uses: copperheadhq/copperhead/.github/workflows/check-reusable.yml@<tag-or-sha>
    with:
      action-ref: <tag-or-sha>
```

### Status badge

Add a status badge to your hardware repository's `README.md` (replace `<owner>` and `<repo>` with your repository slug, and `copperhead.yml` if you named the workflow file differently):

```markdown
[![Hardware CI](https://github.com/<owner>/<repo>/actions/workflows/copperhead.yml/badge.svg)](https://github.com/<owner>/<repo>/actions/workflows/copperhead.yml)
```

### Action inputs

| Input | Default | Description |
| --- | --- | --- |
| `repo-path` | `.` | Path to the target KiCad repository (`--repo`). |
| `kicad-version` | `10.0` | KiCad release series to install on Ubuntu runners (`10.0`, `9.0`, or `8.0`). |
| `copperhead-version` | `latest` | `copperhead` npm version or dist-tag (`local` runs from the action checkout). |
| `node-version` | `20` | Node.js version to set up. |
| `install-kicad` | `true` | Install KiCad and `kicad-footprints` via apt on Ubuntu runners. |
| `install-symbols` | `false` | Also install `kicad-symbols` and seed `sym-lib-table` when missing (unnecessary when symbols are vendored). |
| `seed-fp-lib-table` | `true` | Seed `~/.config/kicad/<ver>/fp-lib-table` from KiCad's template when missing. |
| `step-summary` | `true` | Write a Markdown check summary to `$GITHUB_STEP_SUMMARY` (includes collapsible `copperhead check` violation details on ERC or DRC failure). |
| `require-hardware` | `true` | Fail if `.copperhead/config.json` is missing or if both ERC and DRC were skipped. |
| `install-openspec` | `auto` | Install `@fission-ai/openspec` (`auto` installs when `<repo-path>/openspec/config.yaml` exists, `true` always installs, `false` skips). |
| `openspec-version` | `latest` | `@fission-ai/openspec` npm version or dist-tag to install when OpenSpec setup runs. |
| `working-directory` | `.` | Working directory where `copperhead check` runs. |

### Action outputs

| Output | Description |
| --- | --- |
| `ok` | `"true"` if all gating checks passed, `"false"` otherwise. |
| `erc-ok`, `erc-violations` | ERC result (`"true"`, `"false"`, or `"skipped"`) and violation count. |
| `drc-ok`, `drc-violations` | DRC result (`"true"`, `"false"`, or `"skipped"`) and violation count. |
| `drc-unrouted`, `drc-intrinsic`, `drc-stale-fills` | Unrouted connection count, library-intrinsic finding count, and stale pour fill flag. |
| `drift-ok`, `drift-mismatches` | Doc-drift result (`"true"` or `"false"`) and mismatch count. |
| `openspec-ok`, `constraints-ok` | OpenSpec validation result (`"true"`, `"false"`, or `"skipped"`) and constraint check result. |
| `legibility-score` | Advisory schematic legibility score (`0`-`100`), or empty when skipped. |
| `result-json` | Path to the raw JSON output file emitted by `copperhead --json check`. |

## `sync`: resolve, under truth precedence

`sync` has two phases: a deterministic verify phase, then an LLM resolve phase. It reconciles the design state under a fixed notion of which source wins:

- **KiCad files are as-built facts.** What the schematic and board actually say is what is true.
- **Specs and budgets are requirements.** What the design is supposed to satisfy.

```bash
copperhead sync --dry-run   # print the inconsistency report, write nothing
copperhead sync             # resolve drift
```

| Exit code | Meaning |
| --- | --- |
| `0` | Clean, or drift resolved successfully. |
| `1` | The resolve phase failed. |
| `2` | Requirement violations found. |

Exit code 2 is the important one. A requirement violation means the as-built design contradicts a stated requirement, and copperhead will **never** auto-resolve that: the fix is an engineering decision, not a bookkeeping one. Drift, where the docs disagree with the files, is resolvable and gets resolved.

## Next

- [Guardrails](/concepts/guardrails/): the invariants this workflow enforces
- [`copperhead check`](/reference/cli/#copperhead-check) and [`copperhead sync`](/reference/cli/#copperhead-sync): full flag reference
