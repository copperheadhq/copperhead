#!/usr/bin/env node
// Write a PR's or an issue's triage to GitHub: its priority label, its status
// label, and one triage comment, kept up to date by editing it in place. The
// only pr-triage script that writes, and only for the PRs and issues named on
// the command line, which a maintainer has confirmed. Run it with --dry-run first: it prints exactly
// what it would change.
//
// Usage:
//   node .claude/skills/pr-triage/scripts/apply.mjs --pr <n> [--issue <n>] ... [flags]
//
// Flags:
//   --pr <n>           a PR to apply (repeat, or comma-separate: --pr 630,641)
//   --issue <n>        an issue to apply (repeat, or comma-separate)
//   --dry-run          print the plan; change nothing
//   --repo <o/r>       repository (default: the current checkout's repo)
//   --json             machine-readable plan and results
//   --weights <file>   alternative weights file
//
// Rules (SKILL.md, "Labels and the triage comment"):
// - A label a maintainer set by hand is never replaced or removed. The hidden
//   marker in the triage comment records what triage set last; a priority or
//   status label that is not the one recorded there was set by a person.
// - One triage comment per PR, by the account running this script, edited in
//   place on later runs (an edit notifies nobody); never a second comment.
// - Draft PRs and closed PRs and issues are skipped.

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PR_FIELDS, fixesFor, gh, ghRetry, openPrIndex, scorePr, stackContext } from './rank.mjs';
import { ISSUE_FIELDS, scoreIssue } from './issues.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const lc = (s) => String(s || '').toLowerCase();

// ---------- the marker ----------

const MARKER_RE = /<!--\s*pr-triage:v1\s+([^>]*?)\s*-->/;

/** What triage set last, from its comment's marker: `{priority, status}` as label names, or null without a marker. */
export function parseMarker(body) {
  const m = MARKER_RE.exec(body || '');
  if (!m) return null;
  const kv = Object.fromEntries(m[1].split(/\s+/).map((p) => p.split('=')).filter((x) => x.length === 2));
  const val = (v) => (!v || v === 'none' ? null : v);
  return { priority: val(kv.priority), status: val(kv.status) };
}

export const markerLine = (state) => `<!-- pr-triage:v1 priority=${state.priority ?? 'none'} status=${state.status ?? 'none'} -->`;

// ---------- the plan (pure) ----------

const levelByLabel = (W, label) => W.priority.levels.find((L) => lc(L.label) === lc(label)) ?? null;
const statusLabel = (W, key) => (key ? W.status.labels[key].label : null);

/** Reasons as a person reads them: no points, nothing the Waiting-on line already says. */
function why(reasons) {
  return reasons
    .map((x) => x.replace(/^[+-]?\d+(\.\d+)?\s+/, ''))
    .filter((x) => !/^waiting on (a )?maintainer|^CI not run|^no maintainer reply/.test(x))
    .join('; ');
}

function waitingLine(r, W) {
  if (r.kind === 'issue') {
    if (r.waitingOn === 'pr') return `review of ${r.fixedBy.map((n) => `#${n}`).join(', ')}, which ${r.fixedBy.length === 1 ? 'closes' : 'close'} it`;
    if (r.waitingOn === 'reporter') return 'the reporter: a maintainer asked for more information';
    if (r.waitingOn === 'unanswered') return `a maintainer's first reply (${r.waitingDays} day${r.waitingDays === 1 ? '' : 's'} since it was opened)`;
    return r.assignees?.length ? `a fix; assigned to ${r.assignees.join(', ')}` : 'someone to pick it up';
  }
  if (r.waitingOn === 'author') return `the author: ${r.blockers.filter((b) => b !== 'draft').join(', ')}`;
  if (r.blockedBy) return `#${r.blockedBy}, which this PR is stacked on, to merge first`;
  if (r.status === 'ready-to-merge') return 'a maintainer to merge it';
  if (r.ci === 'AWAITING_APPROVAL') return 'a maintainer to approve the CI run, then a review';
  return `a maintainer review (${r.waitingDays} day${r.waitingDays === 1 ? '' : 's'} since the last commit or maintainer reply)`;
}

/** The triage comment. No @-mentions: a login in it is plain text, so it notifies no one. */
export function commentBody(r, W, p) {
  const scored = `${r.priority.id} (${r.priority.name})`;
  const head =
    p.priorityBy === 'maintainer' && p.finalPriority && lc(p.finalPriority) !== lc(r.priority.label)
      ? `**Triage: ${p.finalLabelText}, set by a maintainer** · triage scored it ${scored}`
      : `**Triage: ${scored}**`;
  const lines = [markerLine(p.marker), `${head} · automated ranking by the pr-triage skill, not a review`, ''];
  lines.push(`- **Why:** ${why(r.reasons) || 'no impact signal beyond the baseline'}`);
  lines.push(`- **Waiting on:** ${waitingLine(r, W)}`);
  if (p.finalStatus.length) lines.push(`- **Status:** ${p.finalStatus.map((s) => `\`${s}\``).join(', ')}`);
  const competing = [...new Set((r.competesWith || []).map((c) => `#${c.pr} (issue #${c.issue})`))];
  if (competing.length) lines.push(`- **Competes with:** ${competing.join(', ')}, which close the same issue`);
  if (r.linkedIssues?.length) lines.push(`- **Closes:** ${r.linkedIssues.map((i) => `#${i}`).join(', ')}`);
  if (r.kind === 'issue' && r.fixedBy?.length && r.waitingOn !== 'pr') lines.push(`- **Draft fix:** ${r.fixedBy.map((n) => `#${n}`).join(', ')}`);
  const level = levelByLabel(W, p.finalPriority) ?? W.priority.levels.find((L) => L.id === r.priority.id);
  lines.push(`- **Target:** ${r.kind === 'issue' ? level.issueTarget ?? level.target : level.target}`);
  lines.push('');
  lines.push(
    `_Confirmed by ${p.by ?? 'a maintainer'} on ${p.today}. ${
      r.kind === 'issue'
        ? 'Priority says how much an issue matters (P0 critical, P1 high, P2 medium, P3 low) and comes from what it reports and how many people it affects.'
        : 'Priority says how much a PR matters (P0 critical, P1 high, P2 medium, P3 low) and comes from what it changes, never from CI state or size.'
    } A maintainer can change the \`priority:\` or \`status:\` label by hand; triage keeps a hand-set label._`,
  );
  return lines.join('\n');
}

/** A comment's text without its date line, so a re-run on another day with nothing new is not an edit. */
const undated = (body) => String(body || '').replace(/^_Confirmed by .*$/m, '');

/**
 * What to change on one PR: labels to add and remove, the comment to create
 * or edit, and what is kept because a maintainer set it.
 *
 * @param r         the PR as scorePr scores it
 * @param W         weights.json
 * @param current   `{labels: string[], comment: {id, body} | null, today: 'YYYY-MM-DD', by?: string}`
 */
export function planApply(r, W, current) {
  const prev = parseMarker(current.comment?.body);
  const on = current.labels;
  const has = (label) => on.some((l) => lc(l) === lc(label));
  const add = [];
  const remove = [];
  const kept = [];

  // priority: triage owns only the label its marker says it set
  const triagePri = prev?.priority && has(prev.priority) ? on.find((l) => lc(l) === lc(prev.priority)) : null;
  const handPri = on.filter((l) => lc(l).startsWith(lc(W.priority.labelPrefix)) && l !== triagePri);
  let finalPriority;
  let priorityBy;
  let ownPri = null;
  if (handPri.length) {
    if (triagePri) remove.push(triagePri);
    finalPriority = handPri[0];
    priorityBy = 'maintainer';
    if (lc(handPri[0]) !== lc(r.priority.label)) kept.push(`${handPri.join(', ')} (set by hand; triage scored ${r.priority.id})`);
  } else {
    if (triagePri && lc(triagePri) !== lc(r.priority.label)) remove.push(triagePri);
    if (!has(r.priority.label)) add.push(r.priority.label);
    finalPriority = r.priority.label;
    priorityBy = 'triage';
    ownPri = r.priority.label;
  }

  // status: at most one; a hand-set one wins and triage adds none beside it
  const want = statusLabel(W, r.status);
  const triageSt = prev?.status && has(prev.status) ? on.find((l) => lc(l) === lc(prev.status)) : null;
  const handSt = on.filter((l) => lc(l).startsWith(lc(W.status.labelPrefix)) && l !== triageSt);
  let ownSt = null;
  let finalStatus;
  if (handSt.length) {
    if (triageSt) remove.push(triageSt);
    finalStatus = handSt;
    if (want && !handSt.some((l) => lc(l) === lc(want))) kept.push(`${handSt.join(', ')} (set by hand; triage would set ${want})`);
  } else {
    if (triageSt && lc(triageSt) !== lc(want ?? '')) remove.push(triageSt);
    if (want && !has(want)) add.push(want);
    finalStatus = want ? [want] : [];
    ownSt = want;
  }

  const finalLevel = levelByLabel(W, finalPriority);
  const p = {
    marker: { priority: ownPri, status: ownSt },
    finalPriority,
    finalLabelText: finalLevel ? `${finalLevel.id} (${finalLevel.name})` : finalPriority,
    priorityBy,
    finalStatus,
    today: current.today,
    by: current.by,
  };
  const body = commentBody(r, W, p);
  const comment = !current.comment
    ? { action: 'create', body }
    : undated(current.comment.body) === undated(body)
      ? { action: 'none', id: current.comment.id, body }
      : { action: 'edit', id: current.comment.id, body };
  return { number: r.number, priority: { scored: r.priority.label, final: finalPriority, by: priorityBy }, status: finalStatus, add, remove, kept, comment };
}

// ---------- GitHub ----------

const SINGLE = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {${PR_FIELDS}
  } }
}`;

const SINGLE_ISSUE = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) {${ISSUE_FIELDS}
  } }
}`;

const api = (args) => JSON.parse(ghRetry(['api', ...args]) || 'null');

/** One PR or issue by number, or null when the number is the other kind (GitHub answers that with an error). */
function fetchOne(query, field, owner, name, number) {
  try {
    return api(['graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`]).data.repository[field];
  } catch (e) {
    if (/Could not resolve to an? (Issue|PullRequest)/i.test(String(e.stderr || e.message))) return null;
    throw e;
  }
}

/** The account's own triage comment on a PR, if any: a comment by someone else carrying a marker is ignored. */
function triageComment(slug, number, me) {
  // paged by hand: gh's --slurp needs gh 2.48 or later
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const batch = api([`repos/${slug}/issues/${number}/comments?per_page=100&page=${page}`]);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  const mine = all.filter((c) => lc(c.user?.login) === lc(me) && MARKER_RE.test(c.body || ''));
  const c = mine.at(-1);
  return c ? { id: c.id, body: c.body } : null;
}

function ensureLabels(slug, W, dry) {
  const have = new Set(JSON.parse(gh(['label', 'list', '--repo', slug, '--limit', '500', '--json', 'name'])).map((l) => lc(l.name)));
  const want = [...W.priority.levels, ...Object.values(W.status.labels)];
  const missing = want.filter((l) => !have.has(lc(l.label)));
  if (!dry) for (const l of missing) gh(['label', 'create', l.label, '--repo', slug, '--color', l.color, '--description', l.description]);
  return missing.map((l) => l.label);
}

function execute(slug, plan) {
  if (plan.add.length) gh(['api', '-X', 'POST', `repos/${slug}/issues/${plan.number}/labels`, ...plan.add.flatMap((l) => ['-f', `labels[]=${l}`])]);
  for (const l of plan.remove) gh(['api', '-X', 'DELETE', `repos/${slug}/issues/${plan.number}/labels/${encodeURIComponent(l)}`]);
  if (plan.comment.action === 'create') return api(['-X', 'POST', `repos/${slug}/issues/${plan.number}/comments`, '-f', `body=${plan.comment.body}`]).html_url;
  if (plan.comment.action === 'edit') return api(['-X', 'PATCH', `repos/${slug}/issues/comments/${plan.comment.id}`, '-f', `body=${plan.comment.body}`]).html_url;
  return null;
}

// ---------- main ----------

function parseArgs(argv) {
  const a = { prs: [], issues: [], dry: false, repo: null, json: false, weights: join(HERE, '..', 'weights.json') };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${f} needs a value`);
      return argv[++i];
    };
    if (f === '--pr') a.prs.push(...next().split(',').map((x) => Number(x.replace(/^#/, ''))));
    else if (f === '--issue') a.issues.push(...next().split(',').map((x) => Number(x.replace(/^#/, ''))));
    else if (f === '--dry-run') a.dry = true;
    else if (f === '--repo') a.repo = next();
    else if (f === '--json') a.json = true;
    else if (f === '--weights') a.weights = next();
    else if (f === '-h' || f === '--help') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 24).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      process.exit(0);
    } else throw new Error(`unknown flag ${f}`);
  }
  const all = [...a.prs, ...a.issues];
  if (!all.length || all.some((n) => !Number.isInteger(n) || n < 1)) throw new Error('name what to apply with --pr <n> or --issue <n>');
  return a;
}

function report(results, missing, dry) {
  const out = [];
  if (missing.length) out.push(`${dry ? 'would create' : 'created'} label(s): ${missing.join(', ')}`, '');
  for (const x of results) {
    if (x.skipped) {
      out.push(`${x.kind === 'issue' ? 'issue ' : ''}#${x.number}: skipped (${x.skipped})`, '');
      continue;
    }
    const p = x.plan;
    out.push(`## ${x.kind === 'issue' ? 'Issue ' : ''}#${p.number}: ${p.priority.final}${p.priority.by === 'maintainer' ? ' (set by hand, kept)' : ''}${p.status.length ? ` · ${p.status.join(', ')}` : ''}`);
    out.push(`- labels: ${p.add.length || p.remove.length ? [...p.add.map((l) => `+${l}`), ...p.remove.map((l) => `-${l}`)].join(' ') : 'no change'}`);
    for (const k of p.kept) out.push(`- kept: ${k}`);
    out.push(`- comment: ${p.comment.action === 'none' ? 'no change' : `${p.comment.action}${x.url ? ` ${x.url}` : ''}`}`);
    if (p.comment.action !== 'none') out.push('', '```markdown', p.comment.body, '```');
    out.push('');
  }
  if (dry) out.push('_Dry run: nothing was changed. Re-run without --dry-run to apply exactly this._');
  return out.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const W = JSON.parse(readFileSync(args.weights, 'utf8'));
  const slug = args.repo || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  const [owner, name] = slug.split('/');
  const me = gh(['api', 'user', '--jq', '.login']).trim();
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);

  const index = openPrIndex(owner, name);
  const { blocksCount, stackedOn } = stackContext(index);
  const byIssue = new Map();
  for (const p of index) for (const i of p.closingIssuesReferences.nodes) (byIssue.get(i.number) ?? byIssue.set(i.number, []).get(i.number)).push(p.number);

  const missing = ensureLabels(slug, W, true);
  const results = [];
  for (const number of [...new Set(args.prs)]) {
    const pr = fetchOne(SINGLE, 'pullRequest', owner, name, number);
    if (!pr) results.push({ kind: 'pr', number, skipped: 'no such PR; an issue number goes in --issue' });
    else if (pr.state !== 'OPEN') results.push({ kind: 'pr', number, skipped: `it is ${lc(pr.state)}` });
    else if (pr.isDraft) results.push({ kind: 'pr', number, skipped: 'it is a draft: triage labels ready PRs only' });
    else {
      const r = scorePr(pr, { W, now, blocksCount, stackedOn });
      r.competesWith = r.linkedIssues.flatMap((i) => (byIssue.get(i) || []).filter((n) => n !== r.number).map((n) => ({ pr: n, issue: i })));
      const plan = planApply(r, W, { labels: pr.labels.nodes.map((l) => l.name), comment: triageComment(slug, number, me), today, by: me });
      results.push({ kind: 'pr', number, plan });
    }
  }
  const fixes = fixesFor(index);
  for (const number of [...new Set(args.issues)]) {
    const issue = fetchOne(SINGLE_ISSUE, 'issue', owner, name, number);
    if (!issue) results.push({ kind: 'issue', number, skipped: 'no such issue; a PR number goes in --pr' });
    else if (issue.state !== 'OPEN') results.push({ kind: 'issue', number, skipped: `it is ${lc(issue.state)}` });
    else {
      const r = scoreIssue(issue, { W, now, fixesFor: fixes });
      results.push({ kind: 'issue', number, plan: planApply(r, W, { labels: issue.labels.nodes.map((l) => l.name), comment: triageComment(slug, number, me), today, by: me }) });
    }
  }

  if (!args.dry) {
    if (results.some((x) => x.plan)) ensureLabels(slug, W, false);
    for (const x of results) if (x.plan) x.url = execute(slug, x.plan);
  }
  if (args.json) process.stdout.write(JSON.stringify({ repo: slug, dryRun: args.dry, createdLabels: missing, results }, null, 2) + '\n');
  else process.stdout.write(report(results, missing, args.dry) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    main();
  } catch (e) {
    console.error(`apply.mjs: ${e.message}`);
    process.exit(1);
  }
}
