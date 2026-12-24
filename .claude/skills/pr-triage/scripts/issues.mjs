// Issue scoring for the pr-triage skill: the same priority levels as PRs
// (P0 critical .. P3 low), from what an issue reports and how many people it
// affects, plus the bucket that says what to do with it now. Pure apart from
// fetchIssues; rank.mjs --issues prints it and apply.mjs --issue labels it.
//
// An issue has no CI, diff or size, so readiness and cost do not apply:
// score = impact + urgency, where urgency grows while an outside report waits
// for a maintainer's reply.

import { ghRetry } from './rank.mjs';

const DAY = 86_400_000;
const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const lc = (s) => String(s || '').toLowerCase();
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const hasAny = (labels, list) => (list || []).some((l) => labels.has(lc(l)));
const isBot = (a) => !a || a.__typename === 'Bot' || /\[bot\]$|^github-actions$/i.test(a.login || '');
const isMaintainer = (a, assoc, W) => !isBot(a) && ((W.maintainers || []).some((m) => lc(m) === lc(a?.login)) || MAINTAINER.has(assoc));

export const ISSUE_FIELDS = `
        number title url state createdAt updatedAt
        author { login } authorAssociation
        body
        labels(first: 20) { nodes { name } }
        assignees(first: 5) { nodes { login } }
        reactions { totalCount }
        comments(last: 20) { totalCount nodes { author { login __typename } authorAssociation createdAt body } }`;

const QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 25, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {${ISSUE_FIELDS}
      }
    }
  }
}`;

export function fetchIssues(owner, name) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 80; page++) {
    const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const conn = JSON.parse(ghRetry(args)).data.repository.issues;
    out.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return out;
}

/**
 * Score one issue.
 *
 * @param issue  a GraphQL issue node with ISSUE_FIELDS
 * @param ctx    `{W, now, fixesFor}`: weights.json, the clock, and issue number → open PRs that close it (`{number, isDraft}`)
 */
export function scoreIssue(issue, ctx) {
  const { W, now, fixesFor = new Map() } = ctx;
  const C = W.issues;
  const I = C.impact;
  const labels = new Set(issue.labels.nodes.map((l) => lc(l.name)));
  const title = issue.title || '';
  // the body is read for wording only, and only its start: a long log adds noise, not signal
  const text = `${title}\n${String(issue.body || '').slice(0, C.bodyChars)}`;
  const reasons = [];
  let impact = I.base;
  const add = (pts, why) => {
    impact += pts;
    reasons.push(`${pts >= 0 ? '+' : ''}${pts} ${why}`);
  };

  // --- impact: what it reports ---
  const bugLabel = hasAny(labels, W.labels.bug);
  const featureLabel = hasAny(labels, W.labels.feature);
  // a title naming a safety-rail failure ("commits the user's changes") reports something broken even without a bug word
  const bug = bugLabel || (!featureLabel && (new RegExp(C.bugTitle, 'i').test(title) || new RegExp(C.safetyRailText, 'i').test(title)));
  const feature = !bug && (featureLabel || new RegExp(C.featureTitle, 'i').test(title));
  // a proposal's body discusses gates and security as design; only a report of something broken counts its body's wording
  const secLabel = hasAny(labels, W.labels.security);
  const security = secLabel || new RegExp(C.securityText, 'i').test(bug ? text : title);
  const safetyRail = bug && new RegExp(C.safetyRailText, 'i').test(text);
  if (security) add(I.security, 'security-sensitive');
  if (bug) add(I.bug, bugLabel ? 'bug' : 'bug (from its wording)');
  else if (feature) add(I.feature, 'feature request');
  if (!bug && !feature && hasAny(labels, W.labels.docsOrChore)) add(I.docsOrChore, 'chore/docs');
  if (safetyRail) add(I.safetyRail, 'a safety rail (check, the spec or verification gate, user changes, secrets)');
  if (hasAny(labels, W.labels.priorityArea)) add(I.priorityArea, 'priority area');
  if (hasAny(labels, W.labels.bounty)) add(I.bounty, 'bounty');

  // --- people affected: reactions, and others who wrote in ---
  const comments = issue.comments.nodes;
  const others = new Set(comments.filter((c) => !isBot(c.author) && !isMaintainer(c.author, c.authorAssociation, W) && lc(c.author?.login) !== lc(issue.author?.login)).map((c) => lc(c.author.login)));
  const affected = issue.reactions.totalCount + others.size;
  if (affected > 0) {
    const pts = round(Math.min(I.affectedMax, (affected / 5) * I.affectedPer5), 1);
    if (pts > 0) add(pts, `${affected} other ${affected === 1 ? 'person' : 'people'} affected`);
  }

  // --- who it waits on ---
  const authorIsMaintainer = isMaintainer(issue.author, issue.authorAssociation, W);
  const maint = comments.filter((c) => isMaintainer(c.author, c.authorAssociation, W));
  const lastMaint = Math.max(0, ...maint.map((c) => Date.parse(c.createdAt)));
  const otherTimes = comments.filter((c) => !isBot(c.author) && !isMaintainer(c.author, c.authorAssociation, W)).map((c) => Date.parse(c.createdAt));
  const lastOther = Math.max(authorIsMaintainer ? 0 : Date.parse(issue.createdAt), ...otherTimes, 0);
  const lastHuman = Math.max(Date.parse(issue.createdAt), lastMaint, lastOther);
  const idleDays = (now - lastHuman) / DAY;
  const fixes = (fixesFor.get(issue.number) || []).slice().sort((a, b) => Number(a.isDraft) - Number(b.isDraft) || a.number - b.number);
  const readyFix = fixes.find((p) => !p.isDraft);

  let waitingOn;
  let waitingDays = 0;
  if (readyFix) waitingOn = 'pr';
  else if (!authorIsMaintainer && !maint.length) {
    waitingOn = 'unanswered';
    waitingDays = (now - Date.parse(issue.createdAt)) / DAY;
  } else if (lastOther > lastMaint) {
    waitingOn = 'maintainer';
    waitingDays = (now - lastOther) / DAY;
  } else {
    const lastMaintBody = maint.at(-1)?.body || '';
    waitingOn = maint.length && !authorIsMaintainer && /\?/.test(lastMaintBody) ? 'reporter' : 'maintainer';
  }
  const urgency = waitingOn === 'unanswered' || (waitingOn === 'maintainer' && waitingDays > 0) ? Math.min(C.urgency.max, (waitingDays / 7) * C.urgency.perWeek) : 0;
  if (urgency >= 0.25) reasons.push(`+${round(urgency, 1)} ${waitingOn === 'unanswered' ? 'no maintainer reply' : 'waiting on a maintainer'} ${Math.floor(waitingDays)}d`);

  // --- priority: the PR levels, with the issue's own flags ---
  const flags = { securityFix: secLabel || (security && bug), safetyRailFix: safetyRail && bug };
  const levels = W.priority.levels;
  const level = levels.find((L, i) => (L.when || []).some((w) => flags[w]) || (L.minImpact !== undefined && impact >= L.minImpact) || i === levels.length - 1);
  const priorityWhy = (level.when || []).some((w) => flags[w])
    ? flags.securityFix && (level.when || []).includes('securityFix')
      ? 'security problem'
      : 'a bug in a safety rail'
    : level.minImpact !== undefined
      ? `impact ${round(impact)} ≥ ${level.minImpact}`
      : `impact ${round(impact)} below every other level`;
  const priority = { id: level.id, name: level.name, label: level.label, target: level.target, why: priorityWhy };

  // --- bucket ---
  const parkLabel = hasAny(labels, W.labels.park.filter((l) => !(l === 'stale' && waitingOn !== 'reporter')));
  const stale = waitingOn === 'reporter' && idleDays > C.staleDays;
  let bucket;
  if (parkLabel || (stale && !security)) bucket = 'park';
  else if (readyFix) bucket = 'has-pr';
  else if (waitingOn === 'reporter') bucket = 'needs-info';
  else if (level.id === 'P0' || level.id === 'P1') bucket = 'do-now';
  else if (waitingOn === 'unanswered') bucket = 'unanswered';
  else bucket = 'backlog';
  if (parkLabel) reasons.push(`park label (${[...labels].filter((l) => W.labels.park.includes(l)).join(', ')})`);
  else if (stale) reasons.push(`no reply to a maintainer's question for ${Math.floor(idleDays)}d`);
  if (fixes.length && !readyFix) reasons.push(`draft fix #${fixes[0].number}`);

  return {
    kind: 'issue',
    number: issue.number,
    title,
    url: issue.url,
    author: issue.author?.login ?? 'ghost',
    bucket,
    score: round(Math.max(0, impact + urgency)),
    impact: round(impact),
    urgency: round(urgency),
    security,
    priority,
    priorityLabels: [...labels].filter((l) => l.startsWith(lc(W.priority.labelPrefix))),
    status: waitingOn === 'reporter' ? 'needs-info' : null,
    blockedBy: null,
    waitingOn,
    waitingDays: Math.floor(waitingDays),
    idleDays: Math.floor(idleDays),
    ageDays: Math.floor((now - Date.parse(issue.createdAt)) / DAY),
    blockers: [],
    reasons,
    labels: [...labels],
    assignees: issue.assignees.nodes.map((a) => a.login),
    fixedBy: fixes.map((p) => p.number),
    linkedIssues: [],
    competesWith: [],
  };
}

export const ISSUE_BUCKETS = [
  ['do-now', '🔥 Do now', 'P0 and P1 problems that no open PR fixes yet: pick them up or assign them'],
  ['unanswered', '💬 Unanswered', 'outside reports no maintainer has replied to: reply, even if only to confirm'],
  ['has-pr', '🔧 Fix in review', 'an open PR closes it: review that PR instead'],
  ['backlog', '📋 Backlog', 'acknowledged, normal priority'],
  ['needs-info', '❓ Needs info', 'a maintainer asked the reporter something and is waiting for the answer'],
  ['park', '🧊 Park / close', "stale after a maintainer's question, or labelled wontfix/duplicate/invalid"],
];

export function issueNextAction(r) {
  switch (r.bucket) {
    case 'do-now':
      return r.assignees.length ? `assigned to ${r.assignees.join(', ')}: check on it` : 'pick up or assign';
    case 'unanswered':
      return 'reply';
    case 'has-pr':
      return `/pr-review ${r.fixedBy[0]}`;
    case 'backlog':
      return r.assignees.length ? `assigned to ${r.assignees.join(', ')}` : 'when there is time';
    case 'needs-info':
      return 'wait for the reporter';
    case 'park':
      return 'close or ask the reporter';
  }
}
