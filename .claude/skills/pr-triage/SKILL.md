---
name: pr-triage
description: Rank copperhead's open pull requests by priority and sort them into action buckets (do now, quick wins, review queue, needs author, park), so the highest-impact PRs get reviewed first. Use when the user asks which PRs to look at, to prioritize or triage the PR queue, or invokes /pr-triage (optionally with --top N, --area <name>, --include-drafts).
allowed-tools: Bash(gh:*), Bash(node:*)
compatibility: Requires the gh CLI, authenticated against copperheadhq/copperhead.
metadata:
  author: copperhead
  version: "1.0"
---

Rank every open PR and tell the user what to work on first. This skill is **read-only**: never label, comment on, review, close or merge a PR, and never check anything out. If the user asks for any GitHub write (for example "label them P0–P3" or "close the parked ones"), confirm the exact list with them first and only then run it.

**Input**: optional flags, passed straight to the script: `--top <n>`, `--area <name>` (e.g. `bom-export`, matches label `area:bom-export`), `--include-drafts`. Default: all non-draft open PRs, report shows the top 30.

## Steps

1. **Score, deterministically.** Run
   `node .claude/skills/pr-triage/scripts/rank.mjs --top 30 --save <scratchpad>/pr-triage.json [user flags]`
   (it takes about a minute for ~300 PRs: a handful of paged GraphQL calls, no per-PR requests). For a follow-up question in the same session, re-score from the saved dump with `--input <scratchpad>/pr-triage.json` instead of fetching again. Use `--json` when you need fields the table hides (`blockers`, `waitingOn`, `waitingDays`, `competesWith`, `overlapsWith`, `labels`). Never invent or adjust a score by hand; if the script fails, report the error and stop.

2. **Judge the top of the list, not all of it.** For the PRs in 🔥 Do now and the first ~10 ⚡ Quick wins, read titles and, where the score's reasons look thin or surprising, the body (`gh pr view <n> --json body,files`). Do not read diffs. Look for what the numbers miss:
   - **Competing PRs**: rows marked `⚠ same issue as #…` close the same issue. Name the strongest candidate (CI that actually ran green, smallest, most complete) and say the rest can probably be closed once it merges.
   - **Merge-order hazards**: rows that `overlap` on the same critical src files will conflict with each other; suggest an order.
   - **Mis-scored PRs**: e.g. a `fix:` title that is really a refactor, or an unlabelled PR whose body describes data loss or a broken safety rail (spec-gate, verification gate, `check` going online, secrets). Flag it and say which way the rank should move; do not rewrite the table.

3. **Report.** Lead with the 5 PRs to do first, each with one line on *why* and the next action (`/pr-review <n>`, merge, or ping the author). Then paste the script's bucket table and sections as-is, then your notes from step 2 (competitors, merge order, mis-scores). End with the counts for 🛠 Needs author and 🧊 Park, as one line each: those are pings and closes, not reviews.

4. **Offer the next step** in one line: run `/pr-review` on the #1 PR, or rerun with `--area` / `--top`.

## How the score works

`score = (impact + urgency) × readiness × costFactor`. Every weight, label list and path list is in `weights.json`; tune there, not in the script.

- **Impact**: security (label, title, or touches `src/util/redact.ts`) ≫ bug fix (label, linked-issue label, or `fix:` title) > feature, and a bug or feature claim counts only when the PR changes a file under `srcPrefix` (`src/`), so a `fix:` PR that adds only docs or scripts gets nothing for its title; plus critical-path files (agent loop/tools, `check`, sexp/spans, openspec gate), priority areas, bounty, linked-issue engagement, stacked PRs this one unblocks, and approval. Docs/chore subtract.
- **Urgency**: grows while the PR waits on a *maintainer* (no maintainer review or comment since the last commit), capped. A maintainer is a login in `weights.json` `maintainers` or a public OWNER/MEMBER/COLLABORATOR: GitHub reports private org members as NONE or CONTRIBUTOR, so keep that list current. Waiting on the author earns nothing.
- **Readiness**: multiplier from CI state, merge conflicts, outstanding change requests, draft. CI shows `not run (needs approval)` when a fork PR's workflows wait for a maintainer to approve them: lint and CLA may be green while the tests never ran, so the next action starts with approving the runs.
- **Cost**: smaller changed-src size ranks higher (lock files, fixtures and docs don't count).

Buckets, in the order to work them: **do-now** (security, or impact ≥ `doNowImpact`, and ready), **quick-win** (ready and ≤ `quickWinLines` src lines, or approved), **queue** (ready), **needs-author** (CI failing / conflicts / changes requested), **park** (`wontfix`/`duplicate`/`invalid`, or the author went quiet for `staleDays`). A PR ignored by maintainers is never parked as stale, even when the stale bot has labelled it.
