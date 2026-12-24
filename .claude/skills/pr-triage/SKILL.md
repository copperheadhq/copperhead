---
name: pr-triage
description: Rank copperhead's open pull requests, or its open issues, by priority (P0 critical, P1 high, P2 medium, P3 low) and sort them into action buckets (for PRs do now, quick wins, review queue, needs author, park; for issues do now, unanswered, fix in review, backlog, needs info, park), so the highest-impact work gets attention first; once the user confirms, label them and post one triage comment on each. Use when the user asks which PRs or issues to look at, to prioritize, triage or label the PR or issue queue, or invokes /pr-triage (optionally with --issues, --top N, --area <name>, --include-drafts).
allowed-tools: Bash(gh:*), Bash(node:*)
compatibility: Requires the gh CLI, authenticated against copperheadhq/copperhead.
metadata:
  author: copperhead
  version: "1.2"
---

Rank every open PR (or, with `--issues`, every open issue) and tell the user what to work on first. Ranking is **read-only**. The one write this skill makes is step 5: a priority label, a status label and one triage comment on PRs and issues the user has confirmed by number, through `scripts/apply.mjs`. Never review, close or merge a PR, never close an issue, never check anything out, and never apply anything the user did not name. For any other GitHub write (for example "close the parked ones"), confirm the exact list with the user first and only then run it.

**Input**: optional flags, passed straight to the script: `--issues` (rank issues instead of PRs; the user asking about issues means this), `--top <n>`, `--area <name>` (e.g. `bom-export`, matches label `area:bom-export`), `--include-drafts` (PRs only). Default: all non-draft open PRs, report shows the top 30. When the user asks for both, run both and report PRs first.

## Steps

1. **Score, deterministically.** Run
   `node .claude/skills/pr-triage/scripts/rank.mjs --top 30 --save <scratchpad>/pr-triage.json [user flags]`
   (it takes about a minute for ~300 PRs: a handful of paged GraphQL calls, no per-PR requests). For a follow-up question in the same session, re-score from the saved dump with `--input <scratchpad>/pr-triage.json` instead of fetching again. Use `--json` when you need fields the table hides (`blockers`, `waitingOn`, `waitingDays`, `competesWith`, `overlapsWith`, `labels`). Never invent or adjust a score by hand; if the script fails, report the error and stop.

2. **Judge the top of the list, not all of it.** For the PRs in 🔥 Do now and the first ~10 ⚡ Quick wins, read titles and, where the score's reasons look thin or surprising, the body (`gh pr view <n> --json body,files`). Do not read diffs. Look for what the numbers miss:
   - **Competing PRs**: rows marked `⚠ same issue as #…` close the same issue. Name the strongest candidate (CI that actually ran green, smallest, most complete) and say the rest can probably be closed once it merges.
   - **Merge-order hazards**: rows that `overlap` on the same critical src files will conflict with each other; suggest an order.
   - **Mis-scored PRs**: e.g. a `fix:` title that is really a refactor, or an unlabelled PR whose body describes data loss or a broken safety rail (spec-gate, verification gate, `check` going online, secrets). Flag it and say which way the rank should move; do not rewrite the table.

3. **Report.** Lead with the 5 PRs to do first, each with one line on *why* and the next action (`/pr-review <n>`, merge, or ping the author). Then paste the script's bucket table and sections as-is, then your notes from step 2 (competitors, merge order, mis-scores). End with the counts for 🛠 Needs author and 🧊 Park, as one line each: those are pings and closes, not reviews.

   For issues (`--issues`, saved with `--save <scratchpad>/issue-triage.json`), judge 🔥 Do now and 💬 Unanswered the same way. Look for an unlabelled report whose wording the score missed (a false green from `check`, lost user work, a leaked secret), a duplicate of another open issue, and a 🔧 Fix in review issue whose PR is parked or competing: name the PR worth reviewing. An issue's bug or feature kind comes from its labels, else from its title's wording, so say when a label would settle it.

4. **Offer the next step** in one line: run `/pr-review` on the #1 PR (or on the fix of the #1 issue), label PRs or issues (step 5), or rerun with `--issues` / `--area` / `--top`.

5. **Label and comment, only on confirmation.** When the user asks to label PRs or issues, or `/pr-review` hands one over after a review:
   1. Run `node .claude/skills/pr-triage/scripts/apply.mjs --pr <n>[,<n>…] --issue <n>[,<n>…] --dry-run` (either flag alone is fine) and show its output whole: each PR's label changes, the labels it keeps because a maintainer set them, and the exact comment text. It scores each PR fresh from GitHub (a saved dump may be stale).
   2. Ask the user to confirm, in a paragraph of its own, naming the PRs or issues and the labels (for example: "Label PR #630 and issue #625 `priority:P1-high` and post the triage comment on each?"). A request to "label the top 10" is not that confirmation: it does not say which ones or what goes on them.
   3. Only after a yes, run the same command without `--dry-run`, and report the comment links it prints. If the user changes a priority first ("make #630 P0"), set that label by hand with `gh api -X POST repos/<o>/<r>/issues/<n>/labels -f 'labels[]=priority:P0-critical'` before applying: apply keeps a hand-set label and says so in the comment.

   Never apply to all open PRs or issues at once: every new comment notifies the author and subscribers.

## Labels and the triage comment

Two labels answer two different questions, so they are never folded into one:

| Label | Answers | Changes |
|---|---|---|
| `priority:P0-critical`, `priority:P1-high`, `priority:P2-medium`, `priority:P3-low` | How much does this PR matter? | Only when the PR itself changes |
| `status:needs-author`, `status:blocked`, `status:ready-to-merge` (PRs); `status:needs-info` (issues) | What is it waiting on? | Every few days |

- **Priority** comes from the impact score and two flags, never from CI state, conflicts or size: a P0 with failing CI stays P0 and gets `status:needs-author`. P0 is a security fix (the `security` label, or a security-sensitive bug fix); otherwise it is a maintainer's call (a regression, a broken main or CI), set by hand. P1 is a bug fix with one more signal (critical path, priority area, engaged issue, stacked PRs), or any fix to a `safetyRailPaths` file. P2 is normal work, P3 docs, chores and polish. The levels, thresholds and label colours are in `weights.json` `priority`; its comment records the spread they gave on the live queue.
- **Issues** share the priority levels, scored from what they report: security (label, or the wording of the title, or of a bug report's body), a bug or feature (labels, else the title's wording), a safety rail named in a bug report (`check` reporting clean when it should not, user changes committed or deleted, edits left unverified, the spec gate), priority area, bounty, and people affected (reactions and other commenters). There is no CI or size, so score = impact + urgency, and urgency grows only while an outside report waits for a maintainer's reply. Buckets: 🔥 do now (P0/P1 with no fix in review), 💬 unanswered, 🔧 fix in review (an open, non-draft PR closes it: review that PR), 📋 backlog, ❓ needs info (a maintainer's last comment asks the reporter something), 🧊 park (still unanswered by the reporter after `issues.staleDays`, or a park label). Weights: `weights.json` `issues`.
- **Status** is set only for what GitHub does not already show: waiting on the author (failing CI, conflicts, changes requested), stacked on another open PR, or approved, green and mergeable. A PR simply waiting for review gets none. `status:blocked` for a dependency triage cannot see (such as a fork PR built on another fork PR) is set by hand.
- **A hand-set label wins.** The triage comment starts with a hidden marker, `<!-- pr-triage:v1 priority=… status=… -->`, recording the labels triage set last. A `priority:` or `status:` label that is not the one recorded there was set by a person: apply never replaces or removes it, adds no other label of its kind beside it, and says in the comment that a maintainer set it and what triage scored. Removing the hand-set label hands the PR back to triage.
- **One comment per PR,** by the account running apply, edited in place on later runs (an edit notifies nobody) and left alone when only its date would change. It names the priority, why, what the PR waits on, the issues it closes and competing PRs, and the review target, and says it is an automated ranking, not a review. It mentions no one with `@`.
- Draft PRs and closed PRs and issues are skipped. A number given with the wrong flag (an issue in `--pr`) is skipped and named, never guessed. The labels are created on the first non-dry run if the repository lacks them.

## How the score works

`score = (impact + urgency) × readiness × costFactor`. Every weight, label list and path list is in `weights.json`; tune there, not in the script.

- **Impact**: security (label, title, or touches `src/util/redact.ts`) ≫ bug fix (label, linked-issue label, or `fix:` title) > feature, and a bug or feature claim counts only when the PR changes a file under `srcPrefix` (`src/`), so a `fix:` PR that adds only docs or scripts gets nothing for its title; plus critical-path files (agent loop/tools, `check`, sexp/spans, openspec gate), priority areas, bounty, linked-issue engagement, stacked PRs this one unblocks, and approval. Docs/chore subtract.
- **Urgency**: grows while the PR waits on a *maintainer* (no maintainer review or comment since the last commit), capped. A maintainer is a login in `weights.json` `maintainers` or a public OWNER/MEMBER/COLLABORATOR: GitHub reports private org members as NONE or CONTRIBUTOR, so keep that list current. Waiting on the author earns nothing.
- **Readiness**: multiplier from CI state, merge conflicts, outstanding change requests, draft. CI shows `not run (needs approval)` when a fork PR's workflows wait for a maintainer to approve them: lint and CLA may be green while the tests never ran, so the next action starts with approving the runs.
- **Cost**: smaller changed-src size ranks higher (lock files, fixtures and docs don't count).
- **Priority** (the table's Priority column) uses impact and flags only, as above; `labelled …` beside it shows a PR whose current label differs from the score.

Buckets, in the order to work them: **do-now** (security, or impact ≥ `doNowImpact`, and ready), **quick-win** (ready and ≤ `quickWinLines` src lines, or approved), **queue** (ready), **needs-author** (CI failing / conflicts / changes requested), **park** (`wontfix`/`duplicate`/`invalid`, or the author went quiet for `staleDays`). A PR ignored by maintainers is never parked as stale, even when the stale bot has labelled it.
