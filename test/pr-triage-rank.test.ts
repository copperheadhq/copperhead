import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations; tsconfig covers src/ only.
import { scorePr, stackContext } from '../.claude/skills/pr-triage/scripts/rank.mjs';
// @ts-expect-error: as above.
import { parseMarker, planApply } from '../.claude/skills/pr-triage/scripts/apply.mjs';

const W = JSON.parse(readFileSync(new URL('../.claude/skills/pr-triage/weights.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-23T00:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

type Overrides = {
  title?: string;
  labels?: string[];
  approved?: boolean;
  mergeable?: string;
  base?: string;
  files?: string[];
  rollup?: string;
  suites?: string[];
  comments?: { login: string; association?: string; at: string }[];
  reviews?: { login: string; association?: string; state: string; at: string }[];
};

/** A minimal GraphQL PR node, as rank.mjs fetches it. */
function pr(o: Overrides = {}) {
  return {
    number: 1,
    title: o.title ?? 'fix(check): something',
    url: 'https://example.invalid/pull/1',
    isDraft: false,
    createdAt: daysAgo(30),
    author: { login: 'contributor' },
    authorAssociation: 'NONE',
    baseRefName: o.base ?? 'main',
    headRefName: 'fix/something',
    isCrossRepository: true,
    mergeable: o.mergeable ?? 'MERGEABLE',
    reviewDecision: o.approved ? 'APPROVED' : null,
    labels: { nodes: (o.labels ?? []).map((name) => ({ name })) },
    files: { nodes: (o.files ?? ['src/commands/export.ts']).map((path) => ({ path, additions: 10, deletions: 0 })) },
    closingIssuesReferences: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            committedDate: daysAgo(28),
            statusCheckRollup: { state: o.rollup ?? 'SUCCESS' },
            checkSuites: { nodes: (o.suites ?? ['SUCCESS']).map((conclusion) => ({ conclusion })) },
          },
        },
      ],
    },
    reviews: {
      nodes: (o.reviews ?? []).map((r) => ({
        author: { login: r.login },
        authorAssociation: r.association ?? 'NONE',
        state: r.state,
        submittedAt: r.at,
      })),
    },
    comments: {
      nodes: (o.comments ?? []).map((c) => ({
        author: { login: c.login, __typename: 'User' },
        authorAssociation: c.association ?? 'NONE',
        createdAt: c.at,
      })),
    },
  };
}

const score = (o: Overrides = {}, ctx: Record<string, unknown> = {}) => scorePr(pr(o), { W, now: NOW, blocksCount: new Map(), ...ctx });

describe('pr-triage maintainers', () => {
  it('counts a listed maintainer whose association GitHub reports as NONE', () => {
    const untouched = score();
    const acked = score({ comments: [{ login: W.maintainers[0], association: 'NONE', at: daysAgo(1) }] });
    expect(untouched.waitingDays).toBe(28);
    expect(acked.waitingDays).toBe(1);
    expect(acked.urgency).toBeLessThan(untouched.urgency);
  });

  it('does not count a commenter who is neither listed nor a public member', () => {
    expect(score({ comments: [{ login: 'passer-by', association: 'CONTRIBUTOR', at: daysAgo(1) }] }).waitingDays).toBe(28);
  });

  it('still counts a public MEMBER association', () => {
    expect(score({ comments: [{ login: 'someone', association: 'MEMBER', at: daysAgo(2) }] }).waitingDays).toBe(2);
  });

  it("moves a PR to needs-author on a listed maintainer's change request", () => {
    const r = score({ reviews: [{ login: W.maintainers[0], state: 'CHANGES_REQUESTED', at: daysAgo(1) }] });
    expect(r.blockers).toContain('changes requested');
    expect(r.bucket).toBe('needs-author');
  });
});

describe('pr-triage bug points need a src/ change', () => {
  it('gives a fix: title its points when src/ changes', () => {
    expect(score().reasons).toContain(`+${W.impact.bug} bug fix`);
  });

  it('gives a fix: title nothing when the PR only adds reports and scripts', () => {
    const r = score({ files: ['docs/findings.md', 'tests/e2e/run.sh', 'reports/e2e.md'] });
    expect(r.reasons.some((x: string) => x.includes('bug fix'))).toBe(false);
    expect(r.reasons).toContain('0 fix title, but no src/ change');
    expect(r.impact).toBeLessThan(score().impact);
  });

  it('gives a feat: title nothing without a src/ change', () => {
    const r = score({ title: 'feat: add a test harness', files: ['tests/harness.sh'] });
    expect(r.reasons.some((x: string) => x.includes('feature'))).toBe(false);
  });
});

describe('pr-triage CI awaiting approval', () => {
  it('reports a green rollup with an ACTION_REQUIRED suite as not run, waiting on a maintainer', () => {
    const r = score({ rollup: 'SUCCESS', suites: ['SUCCESS', 'ACTION_REQUIRED'] });
    expect(r.ci).toBe('AWAITING_APPROVAL');
    expect(r.readiness).toBe(W.readiness.ciAwaitingApproval);
    expect(r.waitingOn).toBe('maintainer');
    expect(r.blockers).toEqual([]);
    expect(r.reasons).toContain('CI not run: workflows await maintainer approval');
  });

  it('keeps a failing rollup as failing even when other suites await approval', () => {
    const r = score({ rollup: 'FAILURE', suites: ['FAILURE', 'ACTION_REQUIRED'] });
    expect(r.ci).toBe('FAILURE');
    expect(r.bucket).toBe('needs-author');
  });

  it('keeps a plain green rollup as success', () => {
    expect(score().ci).toBe('SUCCESS');
  });
});

describe('pr-triage priority comes from impact, never readiness or size', () => {
  it.each([
    ['a security fix', { title: 'fix: redact keys in transcripts', files: ['src/util/redact.ts'] }, 'P0'],
    ['a change labelled security', { title: 'feat: harden the provider', labels: ['security'] }, 'P0'],
    // still security-sensitive, so it earns the points and a careful review, but it fixes nothing
    ['a feature that only touches redact.ts', { title: 'feat: a provider', files: ['src/util/redact.ts'] }, 'P1'],
    ['a bug fix in a safety rail', { files: ['src/agent/tools.ts'] }, 'P1'],
    ['a bug fix on a critical path', { files: ['src/kicad/sexp.ts'] }, 'P1'],
    ['a plain bug fix', {}, 'P2'],
    ['a feature', { title: 'feat: add a cart CSV' }, 'P2'],
    ['a feature in a safety-rail file (a critical path, not a repair)', { title: 'feat: a new tool', files: ['src/agent/tools.ts'] }, 'P2'],
    ['docs', { title: 'docs: fix a typo', files: ['docs/guide.md'] }, 'P3'],
    ['a fix: title with no src/ change', { files: ['tests/run.sh'] }, 'P3'],
  ])('%s is %s', (_name, o, id) => {
    expect(score(o as Overrides).priority.id).toBe(id);
  });

  it('keeps a P0 at P0 while its CI fails: it waits on the author, it does not matter less', () => {
    const r = score({ title: 'fix: redact keys', files: ['src/util/redact.ts'], rollup: 'FAILURE', suites: ['FAILURE'] });
    expect(r.priority).toMatchObject({ id: 'P0', label: 'priority:P0-critical', why: 'security fix' });
    expect(r.bucket).toBe('needs-author');
    expect(r.status).toBe('needs-author');
  });

  it('names the safety rail that makes a bug fix P1', () => {
    expect(score({ files: ['src/commands/check.ts'] }).priority.why).toBe('bug fix in a safety rail (src/commands/check.ts)');
  });

  it('reports the priority labels a PR already carries', () => {
    expect(score({ labels: ['priority:P1-high', 'bug'] }).priorityLabels).toEqual(['priority:p1-high']);
  });
});

describe('pr-triage status', () => {
  it('is ready-to-merge when approved, green and mergeable', () => {
    expect(score({ approved: true }).status).toBe('ready-to-merge');
    expect(score({ approved: true, mergeable: 'UNKNOWN' }).status).toBeNull();
  });

  it('is blocked when stacked on another open PR, naming it', () => {
    const { stackedOn } = stackContext([
      { number: 7, headRefName: 'feat/base', baseRefName: 'main', isCrossRepository: false },
      { number: 1, headRefName: 'feat/top', baseRefName: 'feat/base', isCrossRepository: false },
    ]);
    expect(score({ base: 'feat/base' }, { stackedOn })).toMatchObject({ status: 'blocked', blockedBy: 7 });
  });

  it('is none while a PR simply waits for review', () => {
    expect(score().status).toBeNull();
  });
});

describe('pr-triage apply plan', () => {
  const comment = (priority: string | null, status: string | null = null) => ({ id: 99, body: `<!-- pr-triage:v1 priority=${priority ?? 'none'} status=${status ?? 'none'} -->\nold` });
  const p1 = () => score({ files: ['src/kicad/sexp.ts'] });
  const plan = (r: ReturnType<typeof score>, labels: string[], c: { id: number; body: string } | null = null) => planApply(r, W, { labels, comment: c, today: '2026-12-24', by: 'maint' });

  it('labels an unlabelled PR and creates the one triage comment', () => {
    const p = plan(p1(), ['bug']);
    expect(p.add).toEqual(['priority:P1-high']);
    expect(p.remove).toEqual([]);
    expect(p.comment.action).toBe('create');
    expect(p.comment.body).toMatch(/^<!-- pr-triage:v1 priority=priority:P1-high status=none -->\n\*\*Triage: P1 \(high\)\*\* · automated ranking by the pr-triage skill, not a review/);
    expect(p.comment.body).toContain('- **Target:** review this week');
    expect(p.comment.body).not.toMatch(/@\w/);
  });

  it('moves its own label when the priority changes, and edits its comment instead of posting again', () => {
    const p = plan(p1(), ['priority:P2-medium'], comment('priority:P2-medium'));
    expect(p.add).toEqual(['priority:P1-high']);
    expect(p.remove).toEqual(['priority:P2-medium']);
    expect(p.comment).toMatchObject({ action: 'edit', id: 99 });
  });

  it('keeps a label a maintainer set by hand, and says so', () => {
    const p = plan(p1(), ['priority:P0-critical'], comment('priority:P1-high'));
    expect(p.add).toEqual([]);
    expect(p.remove).toEqual([]);
    expect(p.priority).toEqual({ scored: 'priority:P1-high', final: 'priority:P0-critical', by: 'maintainer' });
    expect(p.kept).toEqual(['priority:P0-critical (set by hand; triage scored P1)']);
    expect(p.comment.body).toContain('**Triage: P0 (critical), set by a maintainer** · triage scored it P1 (high)');
    // triage owns no priority label now, so a later run will not touch the hand-set one
    expect(parseMarker(p.comment.body)).toEqual({ priority: null, status: null });
  });

  it('treats a priority label with no marker as hand-set', () => {
    const p = plan(p1(), ['priority:P3-low']);
    expect(p).toMatchObject({ add: [], remove: [], priority: { final: 'priority:P3-low', by: 'maintainer' } });
  });

  it('removes its own label when a maintainer added another beside it', () => {
    const p = plan(p1(), ['priority:P1-high', 'priority:P0-critical'], comment('priority:P1-high'));
    expect(p.remove).toEqual(['priority:P1-high']);
    expect(p.priority.final).toBe('priority:P0-critical');
  });

  it('sets, moves and clears its own status label, and never touches a hand-set one', () => {
    const failing = score({ files: ['src/kicad/sexp.ts'], rollup: 'FAILURE', suites: ['FAILURE'] });
    expect(plan(failing, []).add).toEqual(['priority:P1-high', 'status:needs-author']);
    const fixed = plan(p1(), ['priority:P1-high', 'status:needs-author'], comment('priority:P1-high', 'status:needs-author'));
    expect(fixed.remove).toEqual(['status:needs-author']);
    const hand = plan(failing, ['priority:P1-high', 'status:blocked'], comment('priority:P1-high'));
    expect(hand.add).toEqual([]);
    expect(hand.remove).toEqual([]);
    expect(hand.kept).toEqual(['status:blocked (set by hand; triage would set status:needs-author)']);
  });

  it('leaves the comment alone when only the date would change', () => {
    const first = plan(p1(), []);
    const again = planApply(p1(), W, { labels: ['priority:P1-high'], comment: { id: 5, body: first.comment.body.replace('2026-12-24', '2026-12-20') }, today: '2026-12-24', by: 'maint' });
    expect(again.comment.action).toBe('none');
    expect(again.add).toEqual([]);
  });

  it('reads no marker from a comment without one', () => {
    expect(parseMarker('just a comment')).toBeNull();
  });
});
