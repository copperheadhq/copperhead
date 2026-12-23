import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations; tsconfig covers src/ only.
import { scorePr } from '../.claude/skills/pr-triage/scripts/rank.mjs';

const W = JSON.parse(readFileSync(new URL('../.claude/skills/pr-triage/weights.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-23T00:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

type Overrides = {
  title?: string;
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
    baseRefName: 'main',
    headRefName: 'fix/something',
    isCrossRepository: true,
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    labels: { nodes: [] },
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

const score = (o: Overrides = {}) => scorePr(pr(o), { W, now: NOW, blocksCount: new Map() });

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
