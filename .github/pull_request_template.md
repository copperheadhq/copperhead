<!--
Fill in every section. You may delete the sections marked "optional", and Architecture when
the PR is not a feature. The PR lint (.github/scripts/pr-lint.mjs) checks the rest and fails
the PR if one is missing or still holds the template's placeholders. Where a section allows
it, write "n/a: <reason>".
Keep prose em-dash-free (use colons, commas, or parentheses).
Reference files as clickable relative links, e.g. [loop.ts](src/agent/loop.ts).
Delete the comments as you go, including this one.
-->

<!-- The issue this closes, so GitHub closes it on merge. Delete the line if there is no issue. -->
Closes #

## What

<!-- One or two sentences: what this PR changes, from the user's point of view. -->

## Why

<!-- The gap or problem this closes, and how you found it (issue, test report, CI failure). -->

## User-visible changes

<!-- What a copperhead user sees differently once this merges: new or changed commands, flags,
     config keys, output, refusals, or files written into their project. Call out breaking
     changes, and anything an existing project must do to keep working (migration).
     These lines feed the release notes. Write "None" for an internal-only change. -->

## Architecture (features)

<!-- Required for a new feature (a PR titled "feat: ..." or "feat(scope): ..."). Delete this
     section for any other PR.
     Where the feature sits in copperhead's architecture (SPEC.md §2: CLI, agent loop, then
     the file / KiCad / memory tool families, with routing behind src/routing-engine/index.ts):
     - Components: the modules added or changed, and the layer each belongs to.
     - Flow: what calls what, and what is read or written (KiCad files, docs/, .copperhead/, git).
     - Boundaries: new dependencies, subprocesses, network calls, config keys, and agent tools
       (which tools are added, and whether they are gated behind a validated proposal).
     - Alternatives considered, in a line or two.
     A diagram helps: Mermaid renders on GitHub. -->

## Design (optional)

<!-- How it works and the load-bearing decisions, for a non-trivial change. If it touches the
     agent loop, safety gates, providers, or the KiCad layer, say how the invariants below are
     preserved. Link to design.md decisions where relevant. -->

## Spec / OpenSpec (optional)

<!-- If this changes spec-level behavior, SPEC.md and the active change artifacts must move together.
     List the OpenSpec change, the affected acceptance criteria (AC-x.y), and any delta specs.
     Delete this section for a pure refactor or a docs-only PR. -->

## Testing

<!-- Real results only, never assumed. -->

### Environment

<!-- What you ran on. KiCad 9 and 10 behave differently, so give the exact KiCad version. -->

- OS:
- Node:
- KiCad:
- Provider / model (live runs only):

### Automated test status

<!-- One status per row: pass / fail / skip / n/a, with counts where it helps.
     Name known pre-existing failures unrelated to this PR below the table, and list new or
     changed tests. -->

| Check | Command | Status |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | |
| Build | `npm run build` | |
| Markdown lint | `npm run lint:md` | |
| Unit + offline | `npm test` | |
| OpenSpec | `openspec validate <change> --strict` | |
| Live-LLM (opt-in) | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `COPPERHEAD_TEST_CODEX=1` | |

### Manual test log

<!-- Exercise the CLI by hand against the manual-tests sandbox (see manual-tests/README.md),
     and paste the commands you ran with their outcome. A PR that changes anything under src/
     must have a real log. Only a PR that touches nothing under src/ may write "n/a: <reason>". -->

- Sandbox variant used (`create` / `edit`):
- Commands run and outcome:

```text
$ <command>
<result>
```

## Visual evidence

<!-- Required for any PR that changes anything under src/: at least one image. Drag images
     into this box to upload them.
     - A CLI screenshot: the terminal running a command from the manual test log, showing the
       changed behavior (the fix, the new output, the refusal).
     - For a schematic, placement, layout, or routing change: before and after renders of the
       board or schematic (`kicad-cli sch export svg`, `kicad-cli pcb export svg`, or the
       viewer), plus the numbers that moved (unrouted nets, DRC count, via count, track length).
     Text logs belong in the manual test log, not here.
     Only a PR that touches nothing under src/ may write "n/a: <reason>". -->

## Docs

<!-- README, configuration reference, .env.example, doc comments, or CHANGELOG/DECISIONS
     entries touched. Write "None" if nothing changed. -->

---

## Invariant checklist

<!-- Hard requirements from SPEC.md. For every line, either tick it ("- [x]") when this PR
     keeps the invariant and you checked that it does, or leave it unticked and add
     "N/A: <reason>" at the end of the line when the PR does not touch that area.
     A plain unticked line fails the lint. A reviewer verifies each. -->

- [ ] **Spec-gated in**: `edit_file`/`write_file` stay structurally absent from the agent tool list until an OpenSpec proposal validates (gated by omission, not prompt text).
- [ ] **Verification-gated out**: mutations still end in ERC (and DRC when the board changed) passing, with repair up to `maxRepairCycles` then rollback to the git snapshot.
- [ ] **`check`/`verify` stays LLM-free and network-free**: nothing reachable from `src/commands/check` touches a provider, an API key, or the network.
- [ ] **No sexp serialization**: the `src/kicad/` parser stays read-only; the agent edits KiCad files only via anchored exact-match text replace, and the deterministic writers (populate, `move_footprint`, the sym-lib-table rewrite, the zone-fill splice) splice located spans and keep every byte they do not change (no round-tripping).
- [ ] **Routing-engine boundary**: code outside `src/routing-engine/` imports only its `index.ts`, and the autorouter works on a scratch copy of the board, never the user's file in place.
- [ ] **File-tool sandbox**: the agent's file tools (read, edit, search) stay confined to the repo root.
- [ ] **Sync-obligations ledger**: post-tool-call hooks keep feeding the ledger, and commit keeps refusing while obligations are open.
- [ ] **Secrets**: transcripts and summaries redact `sk-[A-Za-z0-9_-]+` at write time; keys live only in env vars; `.gitignore` keeps `.env` and `.copperhead/runs/`.
- [ ] **Spec coherence**: if spec-level behavior changed, SPEC.md and the change artifacts (`proposal.md`, `design.md`, delta specs, `tasks.md`) moved together and `openspec validate <change>` passes.
