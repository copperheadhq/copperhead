import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations; tsconfig covers src/ only.
import { lintPullRequest, splitRow } from '../.github/scripts/pr-lint.mjs';

const TEMPLATE = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8');

const IMAGE = '<img width="800" alt="run" src="https://github.com/user-attachments/assets/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab" />';

/** A description that fills in every part of the template the lint checks. */
function filled(overrides: Partial<Record<'closes' | 'arch' | 'manual' | 'visual' | 'table', string>> = {}) {
  const table = overrides.table ?? [
    '| Check | Command | Status |',
    '| --- | --- | --- |',
    '| Typecheck | `npm run typecheck` | pass |',
    '| Build | `npm run build` | pass |',
    '| Unit + offline | `npm test` | 1700 passed, 20 skipped |',
    '| Live-LLM (opt-in) | `OPENAI_API_KEY` | n/a (no model involved) |',
  ].join('\n');
  return [
    overrides.closes ?? 'Closes #123',
    '',
    '## What',
    '',
    'Adds a flag.',
    '',
    '## Why',
    '',
    'Users asked for it.',
    '',
    '## User-visible changes',
    '',
    'New `--fast` flag on `check`.',
    '',
    ...(overrides.arch !== undefined ? ['## Architecture (features)', '', overrides.arch, ''] : []),
    '## Testing',
    '',
    '### Environment',
    '',
    '- OS: macOS 26',
    '- Node: 22',
    '- KiCad: 10.0.8',
    '- Provider / model (live runs only):',
    '',
    '### Automated test status',
    '',
    table,
    '',
    '### Manual test log',
    '',
    overrides.manual ?? '- Sandbox variant used (`create` / `edit`): edit\n- Commands run and outcome:\n\n```text\n$ copperhead check --fast\nERC: 0 violations\n```',
    '',
    '## Visual evidence',
    '',
    overrides.visual ?? IMAGE,
    '',
    '## Docs',
    '',
    'README flag table.',
    '',
    '---',
    '',
    '## Invariant checklist',
    '',
    '- [x] **Spec-gated in**: ...',
    '- [x] **Verification-gated out**: ...',
    '- [x] **`check`/`verify` stays LLM-free and network-free**: ...',
    '- [ ] **No sexp serialization**: ... N/A: no KiCad writer touched',
    '- [ ] **Routing-engine boundary**: ... N/A: routing untouched',
    '- [x] **File-tool sandbox**: ...',
    '- [x] **Sync-obligations ledger**: ...',
    '- [x] **Secrets**: ...',
    '- [x] **Spec coherence**: ...',
  ].join('\n');
}

const SRC = ['src/commands/check.ts', 'test/check.test.ts'];
const DOCS = ['README.md'];

describe('PR lint', () => {
  it('passes a fully filled-in description', () => {
    expect(lintPullRequest({ title: 'fix(check): x', body: filled(), files: SRC }).problems).toEqual([]);
  });

  it('fails the untouched template on every required part', () => {
    const { problems } = lintPullRequest({ title: 'fix: x', body: TEMPLATE, files: SRC });
    const text = problems.join('\n');
    for (const expected of [
      'Closes #',
      '"## What" section is empty',
      '"## Why" section is empty',
      '"## User-visible changes" section is empty',
      '"## Docs" section is empty',
      'Missing: OS, Node, KiCad',
      'Empty: Typecheck, Build, Markdown lint, Unit + offline, OpenSpec, Live-LLM (opt-in)',
      'template placeholder',
      'Visual evidence: this PR changes src/',
      'Undecided:',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('only flags a Closes line that has no number', () => {
    const bad = lintPullRequest({ title: 'fix: x', body: filled({ closes: 'Closes #' }), files: SRC });
    expect(bad.problems.join()).toContain('Closes #');
    const none = lintPullRequest({ title: 'fix: x', body: filled({ closes: '' }), files: SRC });
    expect(none.problems).toEqual([]);
  });

  describe('visual evidence', () => {
    it('requires an image when src/ changed, and does not accept n/a', () => {
      const { problems } = lintPullRequest({
        title: 'fix: x',
        body: filled({ visual: 'n/a: the change is internal' }),
        files: SRC,
      });
      expect(problems.join()).toContain('this PR changes src/');
    });

    it.each([
      ['an <img> tag', IMAGE],
      ['a markdown image', '![before](https://example.com/before.png)'],
      ['a bare user-attachments URL', 'https://github.com/user-attachments/assets/0f1e2d3c-1234'],
      ['a link to an svg render', '[after](https://example.com/after-routing.svg)'],
    ])('accepts %s', (_name, visual) => {
      expect(lintPullRequest({ title: 'fix: x', body: filled({ visual }), files: SRC }).problems).toEqual([]);
    });

    it('accepts n/a with a reason when src/ did not change, but not a bare n/a', () => {
      const ok = lintPullRequest({ title: 'docs: x', body: filled({ visual: 'n/a: README only', manual: 'n/a: docs only' }), files: DOCS });
      expect(ok.problems).toEqual([]);
      for (const visual of ['n/a', 'n/a:', 'n/a: -', 'N/A (...)']) {
        const bare = lintPullRequest({ title: 'docs: x', body: filled({ visual, manual: 'n/a: docs only' }), files: DOCS });
        expect(bare.problems.join(), visual).toContain('Visual evidence');
      }
      const bareLog = lintPullRequest({ title: 'docs: x', body: filled({ visual: 'n/a: docs', manual: 'n/a:' }), files: DOCS });
      expect(bareLog.problems.join()).toContain('needs a reason');
    });

    it('treats an unknown file list as a src/ change', () => {
      const { problems, notes } = lintPullRequest({ title: 'docs: x', body: filled({ visual: 'n/a: docs' }), files: null });
      expect(problems.join()).toContain('this PR changes src/');
      expect(notes.join()).toContain('Could not list');
    });
  });

  describe('architecture', () => {
    it('is required for a feat PR', () => {
      const { problems } = lintPullRequest({ title: 'feat(check): --fast', body: filled(), files: SRC });
      expect(problems.join()).toContain('Architecture: this is a feature PR');
    });

    it('cannot be n/a for a feat PR', () => {
      const { problems } = lintPullRequest({ title: 'feat: x', body: filled({ arch: 'n/a: small' }), files: SRC });
      expect(problems.join()).toContain('cannot mark the architecture section n/a');
    });

    it('passes a feat PR that describes it, and is not required otherwise', () => {
      const arch = '- Components: new `src/commands/fast.ts` in the CLI layer.\n- Flow: CLI calls the KiCad wrapper only.';
      expect(lintPullRequest({ title: 'feat(check)!: x', body: filled({ arch }), files: SRC }).problems).toEqual([]);
      expect(lintPullRequest({ title: 'fix: x', body: filled(), files: SRC }).problems).toEqual([]);
    });
  });

  describe('manual test log', () => {
    it('cannot be n/a when src/ changed', () => {
      const { problems } = lintPullRequest({ title: 'fix: x', body: filled({ manual: 'n/a: covered by unit tests' }), files: SRC });
      expect(problems.join()).toContain('cannot be n/a');
    });

    it('reads n/a inside the template bullets', () => {
      const manual = '- Sandbox variant used (`create` / `edit`): n/a: internal change\n- Commands run and outcome: n/a: covered by unit tests';
      const src = lintPullRequest({ title: 'fix: x', body: filled({ manual }), files: SRC });
      expect(src.problems.join()).toContain('cannot be n/a');
      const docs = lintPullRequest({ title: 'docs: x', body: filled({ manual, visual: 'n/a: docs' }), files: DOCS });
      expect(docs.problems).toEqual([]);
      const noReason = '- Sandbox variant used: edit\n- Commands run and outcome: n/a';
      const bare = lintPullRequest({ title: 'docs: x', body: filled({ manual: noReason, visual: 'n/a: docs' }), files: DOCS });
      expect(bare.problems.join()).toContain('needs a reason');
    });

    it('accepts an n/a sandbox followed by real commands', () => {
      const manual = '- Sandbox variant used (`create` / `edit`): n/a: a throwaway repo\n- Commands run and outcome:\n\n```text\n$ copperhead doctor\nok\n```';
      expect(lintPullRequest({ title: 'fix: x', body: filled({ manual }), files: SRC }).problems).toEqual([]);
    });

    it('rejects a log that names the sandbox but no commands', () => {
      const manual = '- Sandbox variant used (`create` / `edit`): edit\n- Commands run and outcome:';
      const { problems } = lintPullRequest({ title: 'fix: x', body: filled({ manual }), files: SRC });
      expect(problems.join()).toContain('names a sandbox but not what you ran');
    });

    it('rejects the unfilled bullets alone', () => {
      const manual = '- Sandbox variant used (`create` / `edit`):\n- Commands run and outcome:';
      const { problems } = lintPullRequest({ title: 'fix: x', body: filled({ manual }), files: SRC });
      expect(problems.join()).toContain('manual test log is empty');
    });
  });

  describe('invariant checklist', () => {
    it('fails a plain unticked line and a deleted line', () => {
      const body = filled()
        .replace('- [x] **Secrets**: ...', '- [ ] **Secrets**: ...')
        .replace(/- \[x\] \*\*Spec coherence\*\*: \.\.\.\n?/, '');
      const text = lintPullRequest({ title: 'fix: x', body, files: SRC }).problems.join('\n');
      expect(text).toContain('Undecided: Secrets');
      expect(text).toContain('restore them: Spec coherence');
    });

    it('needs a reason after N/A', () => {
      const body = filled().replace('N/A: routing untouched', 'N/A');
      expect(lintPullRequest({ title: 'fix: x', body, files: SRC }).problems.join()).toContain('Undecided: Routing-engine boundary');
    });
  });

  it('reads the status column even when a command contains a pipe', () => {
    expect(splitRow('| Grep | `rg foo | wc -l` | pass |')).toEqual(['Grep', '`rg foo | wc -l`', 'pass']);
    const table = '| Check | Command | Status |\n| --- | --- | --- |\n| Grep | `rg foo | wc -l` | |';
    expect(lintPullRequest({ title: 'fix: x', body: filled({ table }), files: SRC }).problems.join()).toContain('Empty: Grep');
  });

  it('ignores headings inside code blocks', () => {
    const manual = '```text\n$ copperhead check\n## Why\n```';
    const { problems } = lintPullRequest({ title: 'fix: x', body: filled({ manual }), files: SRC });
    expect(problems).toEqual([]);
  });

  it('closes a code block only on a matching fence', () => {
    // A ~~~ line or a fence with an info string inside a ``` block is content, not a close.
    const manual = '```text\n$ cat notes.md\n~~~\n```js\n## Why\n```';
    const { problems } = lintPullRequest({ title: 'fix: x', body: filled({ manual }), files: SRC });
    expect(problems).toEqual([]);
    const longer = '````text\n$ cat README.md\n```\n## Why\n````';
    expect(lintPullRequest({ title: 'fix: x', body: filled({ manual: longer }), files: SRC }).problems).toEqual([]);
  });

  it('asks a release PR only for the parts that apply to it', () => {
    const body = [
      '## What', '', 'Bumps to 0.15.1.', '', '## Why', '', 'Patch release.', '',
      '## User-visible changes', '', '- `.env` is gitignored.', '',
      '## Testing', '', '| Check | Command | Status |', '| --- | --- | --- |', '| Build | `npm run build` | pass |',
    ].join('\n');
    expect(lintPullRequest({ title: 'chore(release): bump the version to 0.15.1', body, files: ['package.json', 'package-lock.json'] }).problems).toEqual([]);
  });
});
