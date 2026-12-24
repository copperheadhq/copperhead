#!/usr/bin/env node
// Deterministic PR priority ranking for the pr-triage skill. Fetches every open
// PR in a few paged GraphQL calls, scores each one with weights.json, and sorts
// them into action buckets, with a priority (P0 critical to P3 low) and a
// status each. No LLM and no writes: it only reads from GitHub; apply.mjs is
// the one script that writes, and only for PRs a maintainer confirmed.
//
// Usage:
//   node .claude/skills/pr-triage/scripts/rank.mjs [flags]
//
// Flags:
//   --top <n>          show only the first n ranked PRs (buckets still apply)
//   --area <name>      only PRs with label area:<name> (or <name> itself)
//   --issues           rank open issues instead of PRs (same priority levels)
//   --include-drafts   rank drafts too (heavily discounted); default: excluded
//   --repo <o/r>       repository (default: the current checkout's repo)
//   --json             machine-readable output instead of markdown
//   --input <file>     score a saved GraphQL dump instead of calling GitHub
//   --save <file>      save the fetched dump (for --input / debugging)
//   --weights <file>   alternative weights file
//
// score = (impact + urgency) * readiness * costFactor   (see weights.json)

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISSUE_BUCKETS, fetchIssues, issueNextAction, scoreIssue } from './issues.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const DAY = 86_400_000;

// ---------- args ----------
function parseArgs(argv) {
  const a = { top: Infinity, area: null, drafts: false, issues: false, repo: null, json: false, input: null, save: null, weights: join(HERE, '..', 'weights.json') };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${f} needs a value`);
      return argv[++i];
    };
    if (f === '--top') a.top = Number(next());
    else if (f === '--area') a.area = next();
    else if (f === '--include-drafts') a.drafts = true;
    else if (f === '--issues') a.issues = true;
    else if (f === '--repo') a.repo = next();
    else if (f === '--json') a.json = true;
    else if (f === '--input') a.input = next();
    else if (f === '--save') a.save = next();
    else if (f === '--weights') a.weights = next();
    else if (f === '-h' || f === '--help') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      process.exit(0);
    } else throw new Error(`unknown flag ${f}`);
  }
  if (!(a.top > 0)) throw new Error('--top must be a positive number');
  return a;
}

// ---------- fetch ----------
/** The fields scorePr reads, shared with apply.mjs's single-PR query. */
export const PR_FIELDS = `
        number title url state isDraft createdAt updatedAt
        author { login }
        authorAssociation
        baseRefName headRefName isCrossRepository
        additions deletions changedFiles
        mergeable reviewDecision
        labels(first: 20) { nodes { name } }
        files(first: 100) { nodes { path additions deletions } }
        closingIssuesReferences(first: 5) {
          nodes { number labels(first: 10) { nodes { name } } reactions { totalCount } comments { totalCount } }
        }
        commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } checkSuites(first: 20) { nodes { conclusion } } } } }
        reviews(last: 10) { nodes { author { login } authorAssociation state submittedAt } }
        comments(last: 10) { nodes { author { login __typename } authorAssociation createdAt } }`;

const QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 25, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {${PR_FIELDS}
      }
    }
  }
}`;

export function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 5 * 60 * 1000 });
}

// GitHub's GraphQL endpoint answers a heavy page with a 502 or 504 now and then; retry those.
export function ghRetry(args, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      return gh(args);
    } catch (e) {
      const transient = /HTTP 50[234]|timed? ?out|ETIMEDOUT|ECONNRESET/i.test(String(e.stderr || e.message));
      if (!transient || i >= tries) throw e;
      execFileSync('sleep', [String(2 * i)]);
    }
  }
}

const LIGHT = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { number isDraft headRefName baseRefName isCrossRepository closingIssuesReferences(first: 5) { nodes { number } } }
    }
  }
}`;

/** Every open PR, light: enough for stacking and for the issues each one closes. */
export function openPrIndex(owner, name) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const args = ['api', 'graphql', '-f', `query=${LIGHT}`, '-F', `owner=${owner}`, '-F', `name=${name}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const conn = JSON.parse(ghRetry(args)).data.repository.pullRequests;
    out.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return out;
}

/** Issue number → the open PRs that close it, `{number, isDraft}`. */
export function fixesFor(prs) {
  const out = new Map();
  for (const p of prs) for (const i of p.closingIssuesReferences.nodes) (out.get(i.number) ?? out.set(i.number, []).get(i.number)).push({ number: p.number, isDraft: !!p.isDraft });
  return out;
}

const slugOf = (repo) => repo || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();

function fetchIssueDump(repo) {
  const slug = slugOf(repo);
  const [owner, name] = slug.split('/');
  return { kind: 'issues', repo: slug, fetchedAt: new Date().toISOString(), issues: fetchIssues(owner, name), prs: openPrIndex(owner, name) };
}

function fetchAll(repo) {
  const slug = slugOf(repo);
  const [owner, name] = slug.split('/');
  const prs = [];
  let cursor = null;
  for (let page = 0; page < 80; page++) {
    const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const res = JSON.parse(ghRetry(args));
    const conn = res.data.repository.pullRequests;
    prs.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return { repo: slug, fetchedAt: new Date().toISOString(), prs };
}

// ---------- scoring ----------
const lc = (s) => String(s || '').toLowerCase();
const hasAny = (labels, list) => list.some((l) => labels.has(lc(l)));
const isBot = (actor) => !actor || actor.__typename === 'Bot' || /\[bot\]$|^github-actions$/i.test(actor.login || '');
// GitHub reports private org members as NONE or CONTRIBUTOR, so the configured login list is
// the reliable signal; a public OWNER/MEMBER/COLLABORATOR association still counts.
const isMaintainer = (actor, association, W) =>
  !isBot(actor) && ((W.maintainers || []).some((m) => lc(m) === lc(actor?.login)) || MAINTAINER.has(association));
const days = (from, now) => Math.max(0, (now - Date.parse(from)) / DAY);
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

function srcLines(files, ignore) {
  let n = 0;
  for (const f of files) if (!ignore.some((p) => f.path.includes(p))) n += f.additions + f.deletions;
  return n;
}

export function scorePr(pr, ctx) {
  const { W, now, blocksCount, stackedOn = new Map() } = ctx;
  const I = W.impact, R = W.readiness;
  const labels = new Set(pr.labels.nodes.map((l) => lc(l.name)));
  const files = pr.files.nodes;
  const issues = pr.closingIssuesReferences.nodes;
  const issueLabels = new Set(issues.flatMap((i) => i.labels.nodes.map((l) => lc(l.name))));
  const title = pr.title || '';
  const reasons = [];
  let impact = I.base;
  const add = (pts, why) => { impact += pts; reasons.push(`${pts >= 0 ? '+' : ''}${pts} ${why}`); };

  // --- impact ---
  const security =
    hasAny(labels, W.labels.security) ||
    new RegExp(W.securityTitle, 'i').test(title) ||
    files.some((f) => W.securityPaths.some((p) => f.path === p || f.path.startsWith(p)));
  if (security) add(I.security, 'security-sensitive');

  const docsOnly = files.length > 0 && files.every((f) => f.path.endsWith('.md') || f.path.startsWith('docs/'));
  // A "fix:" title or bug label is a claim; a PR that changes no source file fixes no code bug
  // (docs dumps, shell scripts, reports), so the points need a change under srcPrefix.
  const srcPrefix = W.srcPrefix ?? 'src/';
  const touchesSrc = files.some((f) => f.path.startsWith(srcPrefix));
  const bugClaim = hasAny(labels, W.labels.bug) || hasAny(issueLabels, W.labels.bug) || /^(fix|hotfix)(\(.+?\))?!?:/i.test(title) || /^fix\b/i.test(title);
  const featureClaim = hasAny(labels, W.labels.feature) || /^feat(\(.+?\))?!?:/i.test(title);
  const bug = !docsOnly && touchesSrc && bugClaim;
  if (bug) add(I.bug, 'bug fix');
  else if (!docsOnly && touchesSrc && featureClaim) add(I.feature, 'feature');
  else if (!docsOnly && (bugClaim || featureClaim)) reasons.push(`0 ${bugClaim ? 'fix' : 'feat'} title, but no ${srcPrefix} change`);

  if (docsOnly) add(I.docsOnly, 'docs only');
  else if (!bug && !security && (hasAny(labels, W.labels.docsOrChore) && !hasAny(labels, W.labels.feature) || /^(chore|docs|ci|style)(\(.+?\))?:/i.test(title))) add(I.docsOrChore, 'chore/docs');

  if (files.some((f) => W.criticalPaths.some((p) => f.path === p || f.path.startsWith(p)))) add(I.criticalPath, 'touches critical path');
  if (hasAny(labels, W.labels.priorityArea)) add(I.priorityArea, 'priority area');
  if (hasAny(labels, W.labels.bounty) || hasAny(issueLabels, W.labels.bounty)) add(I.bounty, 'bounty');

  const engagement = issues.reduce((s, i) => s + i.reactions.totalCount + i.comments.totalCount, 0);
  if (engagement > 0) {
    const pts = round(Math.min(I.issueEngagementMax, (engagement / 5) * I.issueEngagementPer5), 1);
    if (pts > 0) add(pts, `linked issue engagement (${engagement})`);
  }

  const blocks = blocksCount.get(pr.headRefName) || 0;
  if (blocks) add(Math.min(I.blocksPrMax, blocks * I.blocksPrEach), `blocks ${blocks} stacked PR${blocks > 1 ? 's' : ''}`);

  const approved = pr.reviewDecision === 'APPROVED';
  if (approved) add(I.approved, 'approved');

  // --- readiness ---
  const last = pr.commits.nodes[0]?.commit;
  const rollup = last?.statusCheckRollup?.state || 'NONE';
  // Workflows on a fork PR wait for a maintainer's "Approve and run" and report ACTION_REQUIRED
  // as a check suite, not in the rollup, so a rollup of SUCCESS can mean only lint and CLA ran.
  // A failing check still wins: that is the author's to fix either way.
  const awaitingApproval = (last?.checkSuites?.nodes || []).some((s) => s.conclusion === 'ACTION_REQUIRED');
  const ci = rollup === 'FAILURE' || rollup === 'ERROR' ? rollup : awaitingApproval ? 'AWAITING_APPROVAL' : rollup;
  const lastCommitAt = last?.committedDate || pr.createdAt;
  const ciFactor = { SUCCESS: R.ciSuccess, NONE: R.ciNone, AWAITING_APPROVAL: R.ciAwaitingApproval ?? R.ciNone, PENDING: R.ciPending, EXPECTED: R.ciPending, FAILURE: R.ciFailing, ERROR: R.ciFailing }[ci] ?? R.ciNone;
  if (ci === 'AWAITING_APPROVAL') reasons.push('CI not run: workflows await maintainer approval');
  const conflicting = pr.mergeable === 'CONFLICTING';

  const maintainerReviews = pr.reviews.nodes.filter((r) => isMaintainer(r.author, r.authorAssociation, W) && r.author?.login !== pr.author?.login);
  const lastChangesReq = maintainerReviews.filter((r) => r.state === 'CHANGES_REQUESTED').at(-1);
  const changesPending = !!lastChangesReq && Date.parse(lastChangesReq.submittedAt) > Date.parse(lastCommitAt);

  let readiness = Math.min(ciFactor, conflicting ? R.conflicting : 1, changesPending ? R.changesRequested : 1);
  if (pr.isDraft) readiness *= R.draft;

  const blockers = [];
  if (ci === 'FAILURE' || ci === 'ERROR') blockers.push('CI failing');
  if (conflicting) blockers.push('merge conflicts');
  if (changesPending) blockers.push('changes requested');
  if (pr.isDraft) blockers.push('draft');

  // --- activity & urgency ---
  const humanEvents = [
    lastCommitAt,
    ...pr.reviews.nodes.filter((r) => !isBot(r.author)).map((r) => r.submittedAt),
    ...pr.comments.nodes.filter((c) => !isBot(c.author)).map((c) => c.createdAt),
  ].filter(Boolean).map(Date.parse);
  const lastActivity = Math.max(...humanEvents);
  const idleDays = (now - lastActivity) / DAY;

  const lastMaintainerTouch = Math.max(
    0,
    ...maintainerReviews.map((r) => Date.parse(r.submittedAt)),
    ...pr.comments.nodes.filter((c) => isMaintainer(c.author, c.authorAssociation, W) && c.author?.login !== pr.author?.login).map((c) => Date.parse(c.createdAt)),
  );
  const waitingOn = blockers.some((b) => b !== 'draft') ? 'author' : pr.isDraft ? 'author' : 'maintainer';
  let urgency = 0;
  let waitingDays = 0;
  if (waitingOn === 'maintainer') {
    const since = Math.max(Date.parse(lastCommitAt), lastMaintainerTouch);
    waitingDays = (now - since) / DAY;
    urgency = Math.min(W.urgency.max, (waitingDays / 7) * W.urgency.perWeek);
    if (urgency >= 0.25) reasons.push(`+${round(urgency, 1)} waiting on maintainer ${Math.floor(waitingDays)}d`);
  }

  // --- cost ---
  const lines = srcLines(files, W.ignoreForSize);
  const costFactor = 1 / (1 + Math.log(1 + lines / W.cost.scaleLines) * W.cost.strength);

  const score = Math.max(0, (impact + urgency) * readiness * costFactor);

  // --- priority: impact and flags only, never readiness or size ---
  const onPath = (paths) => files.filter((f) => (paths || []).some((p) => f.path === p || f.path.startsWith(p))).map((f) => f.path);
  const railFiles = onPath(W.safetyRailPaths);
  // a security label is a maintainer's word; a title or path match only counts on a fix, not on a feature that touches redact.ts
  const securityFix = hasAny(labels, W.labels.security) || (security && bug);
  const flags = { securityFix, safetyRailFix: bug && railFiles.length > 0 };
  const levels = W.priority.levels;
  const level =
    levels.find((L, i) => (L.when || []).some((w) => flags[w]) || (L.minImpact !== undefined && impact >= L.minImpact) || (i === levels.length - 1)) ?? levels.at(-1);
  const priorityWhy = (level.when || []).some((w) => flags[w])
    ? flags.securityFix && (level.when || []).includes('securityFix')
      ? 'security fix'
      : `bug fix in a safety rail (${railFiles[0]})`
    : level.minImpact !== undefined
      ? `impact ${round(impact)} ≥ ${level.minImpact}`
      : `impact ${round(impact)} below every other level`;
  const priority = { id: level.id, name: level.name, label: level.label, target: level.target, why: priorityWhy };
  const labelled = [...labels].filter((l) => l.startsWith(lc(W.priority.labelPrefix)));

  // --- status: what it waits on, only what GitHub does not show ---
  const blockedBy = stackedOn.get(pr.baseRefName) ?? null;
  let status = null;
  if (blockers.some((b) => b !== 'draft')) status = 'needs-author';
  else if (blockedBy) status = 'blocked';
  else if (approved && ci === 'SUCCESS' && pr.mergeable === 'MERGEABLE' && !pr.isDraft) status = 'ready-to-merge';

  // --- bucket ---
  // the stale bot cannot tell who the PR waits on: its label only parks PRs whose author went quiet
  const parkList = W.labels.park.filter((l) => !(l === 'stale' && waitingOn === 'maintainer'));
  const parkLabel = hasAny(labels, parkList);
  if (!parkLabel && labels.has('stale')) reasons.push('stale label, but waiting on maintainer');
  // a PR is only stale if the author went quiet; one ignored by maintainers is neglected, not dead
  const stale = waitingOn === 'author' && idleDays > W.thresholds.staleDays;
  let bucket;
  if (parkLabel || (stale && !security)) bucket = 'park';
  else if (blockers.some((b) => b !== 'draft')) bucket = 'needs-author';
  else if (pr.isDraft) bucket = 'draft';
  else if (security || impact >= W.thresholds.doNowImpact) bucket = 'do-now';
  else if (approved || lines <= W.thresholds.quickWinLines) bucket = 'quick-win';
  else bucket = 'queue';

  if (parkLabel) reasons.push(`park label (${[...labels].filter((l) => parkList.includes(l)).join(', ')})`);
  else if (stale) reasons.push(`no human activity ${Math.floor(idleDays)}d`);

  return {
    number: pr.number,
    title,
    url: pr.url,
    author: pr.author?.login ?? 'ghost',
    bucket,
    score: round(score),
    impact: round(impact),
    urgency: round(urgency),
    readiness: round(readiness),
    costFactor: round(costFactor),
    srcLines: lines,
    ci,
    mergeable: pr.mergeable,
    reviewDecision: pr.reviewDecision,
    isDraft: pr.isDraft,
    security,
    priority,
    /** Priority labels the PR carries now (lower-cased), whoever set them. */
    priorityLabels: labelled,
    status,
    blockedBy,
    waitingOn,
    waitingDays: Math.floor(waitingDays),
    idleDays: Math.floor(idleDays),
    ageDays: Math.floor(days(pr.createdAt, now)),
    blockers,
    reasons,
    labels: [...labels],
    linkedIssues: issues.map((i) => i.number),
    baseRefName: pr.baseRefName,
    files: files.map((f) => f.path),
  };
}

// overlapping src files between PRs -> possible duplicates / merge-order hazards
function overlaps(ranked) {
  const byFile = new Map();
  for (const r of ranked)
    for (const f of r.files)
      if (f.startsWith('src/')) (byFile.get(f) ?? byFile.set(f, []).get(f)).push(r.number);
  const out = new Map();
  for (const [, nums] of byFile)
    if (nums.length > 1)
      for (const n of nums) {
        const s = out.get(n) ?? out.set(n, new Map()).get(n);
        for (const m of nums) if (m !== n) s.set(m, (s.get(m) || 0) + 1);
      }
  for (const r of ranked) {
    const s = out.get(r.number);
    r.overlapsWith = s ? [...s.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, c]) => ({ pr: n, sharedSrcFiles: c })) : [];
  }
}

// several PRs closing the same issue -> pick one, close the rest
function competitors(ranked) {
  const byIssue = new Map();
  for (const r of ranked) for (const i of r.linkedIssues) (byIssue.get(i) ?? byIssue.set(i, []).get(i)).push(r.number);
  for (const r of ranked)
    r.competesWith = r.linkedIssues.flatMap((i) => (byIssue.get(i) || []).filter((n) => n !== r.number).map((n) => ({ pr: n, issue: i })));
}

// ---------- output ----------
const BUCKETS = [
  ['do-now', '🔥 Do now', 'security, bugs, critical-path or blocking PRs that are ready to review'],
  ['quick-win', '⚡ Quick wins', 'ready, and small or already approved: clear these in a batch'],
  ['queue', '📋 Review queue', 'ready, normal priority'],
  ['needs-author', '🛠 Needs author', 'important work blocked on CI, conflicts or requested changes: ping, do not review yet'],
  ['draft', '✏️ Drafts', 'not ready for review'],
  ['park', '🧊 Park / close', 'stale, or labelled wontfix/duplicate/invalid/stale'],
];
const ORDER = Object.fromEntries(BUCKETS.map(([k], i) => [k, i]));

function nextAction(r) {
  switch (r.bucket) {
    case 'do-now':
    case 'queue':
    case 'quick-win': {
      const step = r.bucket === 'quick-win' && r.reviewDecision === 'APPROVED' ? 'merge' : `/pr-review ${r.number}`;
      return r.ci === 'AWAITING_APPROVAL' ? `approve CI runs, then ${step}` : step;
    }
    case 'needs-author': return `ping @${r.author}: ${r.blockers.join(', ')}`;
    case 'draft': return 'wait for ready';
    case 'park': return 'close or ask author';
  }
}

function esc(s) { return String(s).replace(/\|/g, '\\|'); }
let W_PREFIX = 'priority:';

function markdown(result, args) {
  const { repo, fetchedAt, ranked, excludedDrafts, totalOpen } = result;
  const lines = [];
  lines.push(`# PR triage: ${repo}`);
  lines.push('');
  lines.push(`Fetched ${fetchedAt}. ${totalOpen} open PRs; ${ranked.length} ranked${excludedDrafts ? `, ${excludedDrafts} drafts excluded (--include-drafts to rank them)` : ''}${args.area ? `, filtered to area "${args.area}"` : ''}.`);
  lines.push('');
  const byPriority = new Map();
  for (const r of ranked) byPriority.set(r.priority.id, (byPriority.get(r.priority.id) || 0) + 1);
  lines.push(`Priority: ${[...byPriority.entries()].sort().map(([k, n]) => `${k} ${n}`).join(' · ')}. Priority is how much a PR matters; the bucket is what to do with it now.`);
  lines.push('');
  lines.push('| Bucket | Count |');
  lines.push('|---|---|');
  for (const [k, name] of BUCKETS) {
    const n = ranked.filter((r) => r.bucket === k).length;
    if (n) lines.push(`| ${name} | ${n} |`);
  }
  let rank = 0;
  let shown = 0;
  for (const [k, name, blurb] of BUCKETS) {
    const rows = ranked.filter((r) => r.bucket === k);
    if (!rows.length || shown >= args.top) continue;
    lines.push('', `## ${name} (${rows.length})`, '', `_${blurb}_`, '');
    lines.push('| # | PR | Priority | Score | Why | Size | CI | Next |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      if (shown >= args.top) break;
      rank++; shown++;
      const why = r.reasons.slice(0, 3).join('; ') || 'baseline';
      const comp = r.competesWith.length ? `; ⚠ same issue as #${[...new Set(r.competesWith.map((c) => c.pr))].join(', #')}` : '';
      const ov = r.overlapsWith.length ? `; overlaps #${r.overlapsWith.map((o) => o.pr).join(', #')}` : '';
      const ciCell = r.ci === 'AWAITING_APPROVAL' ? 'not run (needs approval)' : r.ci.toLowerCase();
      const pri = `${r.priority.id} ${r.priority.name}${r.priorityLabels.length && !r.priorityLabels.includes(lc(r.priority.label)) ? ` (labelled ${r.priorityLabels.map((l) => l.slice(W_PREFIX.length)).join(', ')})` : ''}`;
      lines.push(`| ${rank} | [#${r.number}](${r.url}) ${esc(r.title.slice(0, 70))} | ${esc(pri)} | ${r.score} | ${esc(why + comp + ov)} | ${r.srcLines} | ${ciCell} | ${esc(nextAction(r))} |`);
    }
  }
  if (shown < ranked.length) lines.push('', `_${ranked.length - shown} more not shown (--top ${args.top})._`);
  lines.push('', '_Priority = impact and the security and safety-rail flags only (P0 critical, P1 high, P2 medium, P3 low); "labelled" shows a PR whose label differs. Score = (impact + urgency) × readiness × cost factor. Size = changed src lines (lock files, fixtures, docs excluded). Weights: `.claude/skills/pr-triage/weights.json`._');
  return lines.join('\n');
}

/**
 * Stacked PRs: a PR whose base is another open PR's head branch is blocked by
 * it. `blocksCount`: head branch → how many PRs stack on it; `stackedOn`: head
 * branch → the PR number that owns it. Takes nodes with at least number,
 * headRefName, baseRefName and isCrossRepository.
 */
export function stackContext(prs) {
  const owners = new Map();
  for (const p of prs) if (!p.isCrossRepository && p.headRefName !== p.baseRefName && !['main', 'master'].includes(p.headRefName)) owners.set(p.headRefName, p.number);
  const blocksCount = new Map();
  for (const p of prs) if (!['main', 'master'].includes(p.baseRefName) && owners.has(p.baseRefName)) blocksCount.set(p.baseRefName, (blocksCount.get(p.baseRefName) || 0) + 1);
  return { blocksCount, stackedOn: owners };
}

function issueMarkdown(result, args) {
  const { repo, fetchedAt, ranked, totalOpen } = result;
  const lines = [`# Issue triage: ${repo}`, '', `Fetched ${fetchedAt}. ${totalOpen} open issues; ${ranked.length} ranked${args.area ? `, filtered to area "${args.area}"` : ''}.`, ''];
  const byPriority = new Map();
  for (const r of ranked) byPriority.set(r.priority.id, (byPriority.get(r.priority.id) || 0) + 1);
  lines.push(`Priority: ${[...byPriority.entries()].sort().map(([k, n]) => `${k} ${n}`).join(' · ')}. Priority is how much an issue matters; the bucket is what to do with it now.`, '');
  lines.push('| Bucket | Count |', '|---|---|');
  for (const [k, name] of ISSUE_BUCKETS) {
    const n = ranked.filter((r) => r.bucket === k).length;
    if (n) lines.push(`| ${name} | ${n} |`);
  }
  let shown = 0;
  for (const [k, name, blurb] of ISSUE_BUCKETS) {
    const rows = ranked.filter((r) => r.bucket === k);
    if (!rows.length || shown >= args.top) continue;
    lines.push('', `## ${name} (${rows.length})`, '', `_${blurb}_`, '', '| # | Issue | Priority | Score | Why | Age | Next |', '|---|---|---|---|---|---|---|');
    for (const r of rows) {
      if (shown >= args.top) break;
      shown++;
      const pri = `${r.priority.id} ${r.priority.name}${r.priorityLabels.length && !r.priorityLabels.includes(lc(r.priority.label)) ? ` (labelled ${r.priorityLabels.map((l) => l.slice(W_PREFIX.length)).join(', ')})` : ''}`;
      const why = r.reasons.slice(0, 3).join('; ') || 'baseline';
      lines.push(`| ${shown} | [#${r.number}](${r.url}) ${esc(r.title.slice(0, 70))} | ${esc(pri)} | ${r.score} | ${esc(why)} | ${r.ageDays}d | ${esc(issueNextAction(r))} |`);
    }
  }
  if (shown < ranked.length) lines.push('', `_${ranked.length - shown} more not shown (--top ${args.top})._`);
  lines.push('', '_Priority = impact and the security and safety-rail flags only. Score = impact + urgency (urgency grows while an outside report waits for a maintainer reply). Bug and feature come from labels, else from the title\'s wording. Weights: `.claude/skills/pr-triage/weights.json` `issues`._');
  return lines.join('\n');
}

function mainIssues(args, W) {
  const dump = args.input ? JSON.parse(readFileSync(args.input, 'utf8')) : fetchIssueDump(args.repo);
  if (dump.kind !== 'issues') throw new Error(`${args.input} is a PR dump; save one with --issues --save`);
  if (args.save) writeFileSync(args.save, JSON.stringify(dump));
  const now = args.input ? Date.parse(dump.fetchedAt) : Date.now();
  W_PREFIX = W.priority.labelPrefix;
  let issues = dump.issues;
  if (args.area) {
    const want = new Set([lc(args.area), lc(`area:${args.area}`)]);
    issues = issues.filter((i) => i.labels.nodes.some((l) => want.has(lc(l.name))));
  }
  const order = Object.fromEntries(ISSUE_BUCKETS.map(([k], i) => [k, i]));
  const ranked = issues.map((i) => scoreIssue(i, { W, now, fixesFor: fixesFor(dump.prs) }));
  ranked.sort((a, b) => order[a.bucket] - order[b.bucket] || b.score - a.score || a.number - b.number);
  const result = { kind: 'issues', repo: dump.repo, fetchedAt: dump.fetchedAt, totalOpen: dump.issues.length, ranked };
  if (args.json) {
    const slim = { ...result, ranked: ranked.slice(0, args.top === Infinity ? undefined : args.top).map((r) => ({ ...r, nextAction: issueNextAction(r) })) };
    process.stdout.write(JSON.stringify(slim, null, 2) + '\n');
  } else process.stdout.write(issueMarkdown(result, args) + '\n');
}

// ---------- main ----------
function main() {
  const args = parseArgs(process.argv.slice(2));
  const W = JSON.parse(readFileSync(args.weights, 'utf8'));
  if (args.issues) return mainIssues(args, W);
  const dump = args.input ? JSON.parse(readFileSync(args.input, 'utf8')) : fetchAll(args.repo);
  if (dump.kind === 'issues') throw new Error(`${args.input} is an issue dump; rank it with --issues`);
  if (args.save) writeFileSync(args.save, JSON.stringify(dump));
  const now = args.input ? Date.parse(dump.fetchedAt) : Date.now();

  const { blocksCount, stackedOn } = stackContext(dump.prs);
  W_PREFIX = W.priority.labelPrefix;

  let prs = dump.prs;
  const excludedDrafts = args.drafts ? 0 : prs.filter((p) => p.isDraft).length;
  if (!args.drafts) prs = prs.filter((p) => !p.isDraft);
  if (args.area) {
    const want = new Set([lc(args.area), lc(`area:${args.area}`)]);
    prs = prs.filter((p) => p.labels.nodes.some((l) => want.has(lc(l.name))));
  }

  const ranked = prs.map((p) => scorePr(p, { W, now, blocksCount, stackedOn }));
  ranked.sort((a, b) => ORDER[a.bucket] - ORDER[b.bucket] || b.score - a.score || a.number - b.number);
  overlaps(ranked);
  competitors(ranked);

  const result = { repo: dump.repo, fetchedAt: dump.fetchedAt, totalOpen: dump.prs.length, excludedDrafts, ranked };
  if (args.json) {
    const slim = { ...result, ranked: ranked.slice(0, args.top === Infinity ? undefined : args.top).map(({ files, ...r }) => ({ ...r, nextAction: nextAction(r) })) };
    process.stdout.write(JSON.stringify(slim, null, 2) + '\n');
  } else process.stdout.write(markdown(result, args) + '\n');
}

// Run only as a script, so test/pr-triage-rank.test.ts can import scorePr.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    main();
  } catch (e) {
    console.error(`rank.mjs: ${e.message}`);
    process.exit(1);
  }
}
