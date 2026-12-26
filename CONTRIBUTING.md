# Contributing to copperhead

Thanks for your interest in contributing. This document covers the practical setup and the one piece of paperwork we require.

By taking part you agree to our [Code of Conduct](.github/CODE_OF_CONDUCT.md). Found a security problem? Do not open an issue: follow the [security policy](.github/SECURITY.md) instead.

## Development setup

Requirements: Node.js >= 20 and, for the KiCad integration paths, a local `kicad-cli` on your PATH.

```bash
npm install
npm run dev -- --help   # run the CLI from source via tsx
npm run typecheck       # tsc, no emit
npm test                # vitest, offline suite
npm run build           # compile to dist/
```

The offline test suite runs without any credentials. Integration tests that call an LLM are skipped automatically unless an API key environment variable is present, so `npm test` is safe to run anywhere.

## Documentation website

The docs site has its own package and lockfile under `docs/`. Installing the
CLI dependencies at the repository root does not install the docs dependencies.
The site requires Node.js 22.12 or newer and npm 10.8.2 or newer.

From the repository root:

```bash
npm --prefix docs ci
npm run docs:dev     # local preview while editing
npm run docs:build   # check the production build
```

## Manual testing

For exercising the CLI by hand against a real repository, see [manual-tests/README.md](manual-tests/README.md). It provides two sandbox variants: `create` (full pipeline from a product brief) and `edit` (`init`, `check`, and the `do` loop on an existing KiCad project).

Any change under `src/` must be exercised by hand in this sandbox before you open a PR. The commands you ran plus their outcome go in the PR's manual test log, and a screenshot of the run (or, for layout and routing work, before and after renders) goes in its visual evidence section (see below).

## Making changes

- This repo uses spec-driven development with OpenSpec. Behavior changes should stay consistent with `openspec/specs/SPEC.md`; if your change alters spec-level behavior, update the spec alongside the code.
- Keep pull requests focused: one logical change per PR.
- Add or update tests for anything you change. The offline suite must stay green.

## Opening a pull request

Opening a PR fills the description with [our template](.github/pull_request_template.md). Fill in every section; you may delete only the ones marked optional, and Architecture when the PR is not a feature.

- **Closes #**: the issue number, so GitHub closes it on merge. Delete the line if there is no issue.
- **What / Why**: what the change does and the gap it closes.
- **User-visible changes**: what a copperhead user sees differently, including breaking changes and any migration an existing project needs. These lines feed the release notes. Write "None" for an internal-only change.
- **Architecture** (required for a `feat` PR): where the feature sits in the architecture (CLI, agent loop, tool families, routing engine): the components and their layer, the flow, and new boundaries such as dependencies, subprocesses, network calls, config keys, and agent tools.
- **Design / Spec** (optional): for non-trivial or spec-level changes, how it works and which acceptance criteria or OpenSpec artifacts move with it.
- **Testing**:
  - Environment: OS, Node, and the exact KiCad version. KiCad 9 and 10 behave differently.
  - Automated test status: a real status on every row (pass / fail / skip / n/a).
  - Manual test log: the commands you ran and their output. Only a PR that touches nothing under `src/` may write "n/a: <reason>".
- **Visual evidence**: required for any PR that changes `src/`. At least one image: a CLI screenshot showing the changed behavior, or, for schematic, placement, layout or routing changes, before and after renders (`kicad-cli sch export svg`, `kicad-cli pcb export svg`, or the viewer) with the numbers that moved. Drag images into the PR description to upload them. Only a PR that touches nothing under `src/` may write "n/a: <reason>".
- **Docs**: what documentation changed, or "None".
- **Invariant checklist**: for every line, tick it when your PR keeps the invariant and you checked, or leave it unticked and end it with "N/A: <reason>" when the PR does not touch that area. A reviewer verifies each.

A release PR (titled `chore(release): ...`) needs only What, Why, User-visible changes, and the automated test status table.

The `PR lint` check ([pr-lint.mjs](.github/scripts/pr-lint.mjs)) runs on every non-draft PR, comments what is missing, and fails until it is fixed. It checks that each required section is present and filled in, not left with the template's placeholders. It verifies presence, not truth: a reviewer still confirms the manual log and screenshots are real and the ticked invariants hold. Keep prose em-dash-free (use colons, commas, or parentheses).

## Contributor License Agreement

Before we can merge your first pull request, you must sign our [Contributor License Agreement](.github/cla/CLA.md) (CLA). This is automated: when you open a PR, the CLA bot checks whether you have signed and, if not, posts instructions. Signing is a one-time comment on the PR; it covers all your future contributions.

Why a CLA and not just the Apache-2.0 inbound license: the CLA lets Copperhead Private Limited relicense the combined work in the future (for example, offering commercial licenses) while the project itself stays Apache-2.0. Your contributions remain yours; you grant us a broad license to them, as described in the agreement.

## License

copperhead is licensed under [Apache-2.0](LICENSE). By contributing, you agree that your contributions will be licensed under its terms, in addition to the grants in the CLA.
