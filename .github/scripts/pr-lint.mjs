// Checks that a PR description follows .github/pull_request_template.md.
//
// Run by .github/workflows/pr-lint.yml, which checks this file out from the PR's base branch
// (never the PR head) and passes the PR's title, body and changed-file list through env vars.
// It verifies presence and the absence of template placeholders, not truth: a reviewer
// (see the pr-review skill) still confirms the content is honest and the ticked invariants hold.
//
// Exported for test/pr-lint.test.ts; run directly, it reads:
//   PR_TITLE, PR_BODY  the PR's title and description
//   PR_FILES           path to a file listing the changed paths, one per line (optional:
//                      when it is missing the PR is treated as changing src/)
//   GITHUB_OUTPUT      where to write `status` (pass | fail) and `report` (the PR comment)

import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPORT_MARKER = '<!-- pr-lint-report -->';

// Every line of the invariant checklist, by a phrase from its bold name.
export const INVARIANTS = [
  ['spec-gated in', 'Spec-gated in'],
  ['verification-gated out', 'Verification-gated out'],
  ['llm-free', '`check`/`verify` stays LLM-free and network-free'],
  ['no sexp serialization', 'No sexp serialization'],
  ['routing-engine boundary', 'Routing-engine boundary'],
  ['file-tool sandbox', 'File-tool sandbox'],
  ['sync-obligations ledger', 'Sync-obligations ledger'],
  ['secrets', 'Secrets'],
  ['spec coherence', 'Spec coherence'],
];

const FEATURE_TITLE = /^feat(\([^)]*\))?!?:/i;
const RELEASE_TITLE = /^chore\(release\)!?:/i;

// An uploaded or linked image or video. GitHub's drag-and-drop inserts either an <img> tag or
// a bare user-attachments URL; a markdown image or a direct link to a media file also counts.
const IMAGE_PATTERNS = [
  /!\[[^\]]*\]\(\s*\S+[^)]*\)/,
  /<img\b[^>]*\bsrc\s*=/i,
  /https:\/\/github\.com\/user-attachments\/assets\/[\w-]+/i,
  /https:\/\/(private-)?user-images\.githubusercontent\.com\/\S+/i,
  /https?:\/\/\S+\.(png|jpe?g|gif|svg|webp|mp4|mov|webm)\b/i,
];

// Template lines that carry no content until the author fills them in.
const EMPTY_LABEL = /^\s*[-*]\s*[^:]+:\s*$/;
const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/** "n/a" with a reason (a word, not just punctuation), at the start of a line or bullet. */
const NA_WITH_REASON = /^\s*(?:[-*]\s*)?n\/a\b[\s:,(–-]*[A-Za-z0-9`]/i;
/** The same reason rule, anywhere in a checklist line. */
const NA_IN_LINE = /\bn\/a\b[\s:,(–-]*[A-Za-z0-9`]/i;
/** The manual log's sandbox label, which on its own says nothing about what was run. */
const SANDBOX_LABEL = /^\s*[-*]\s*sandbox variant\b/i;
const NA_ANY = /^\s*(?:[-*]\s*)?n\/a\b/i;

function normalizeHeading(text) {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9/ -]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits a markdown body into `## ` sections, each with its `### ` subsections.
 * HTML comments are dropped first so the template's guidance never counts as content, and
 * headings inside fenced code blocks are left as content.
 */
export function parseSections(body) {
  const stripped = (body || '').replace(/<!--[\s\S]*?-->/g, '');
  const sections = new Map();
  let section = null;
  let sub = null;
  // The open code fence, e.g. "```" or "~~~~", or null outside a code block. As in CommonMark,
  // a block closes only on a bare fence of the same character, at least as long as the opener.
  let fence = null;
  const preamble = [];
  for (const line of stripped.split(/\r?\n/)) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    }
    const inFence = fence !== null;
    const h2 = !inFence && line.match(/^\s*##\s+(.+?)\s*#*\s*$/);
    const h3 = !inFence && line.match(/^\s*###\s+(.+?)\s*#*\s*$/);
    if (h2) {
      const key = normalizeHeading(h2[1]);
      section = sections.get(key) || { lines: [], subs: new Map() };
      sections.set(key, section);
      sub = null;
      continue;
    }
    if (h3 && section) {
      const key = normalizeHeading(h3[1]);
      sub = section.subs.get(key) || [];
      section.subs.set(key, sub);
      section.lines.push(line);
      continue;
    }
    if (section) {
      section.lines.push(line);
      if (sub) sub.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { stripped, preamble, sections };
}

function findSection(sections, name) {
  for (const [key, value] of sections) if (key.startsWith(name)) return value;
  return undefined;
}

function findSub(section, name) {
  if (!section) return undefined;
  for (const [key, value] of section.subs) if (key.startsWith(name)) return value;
  return undefined;
}

/**
 * Lines that hold real content: not blank, not a fence marker, not a horizontal rule, not an
 * unfilled "- Label:" bullet.
 */
function contentLines(lines) {
  return (lines || []).filter((l) => l.trim() && !FENCE.test(l) && !RULE.test(l) && !EMPTY_LABEL.test(l));
}

function hasContent(lines) {
  return contentLines(lines).length > 0;
}

function hasImage(lines) {
  const text = (lines || []).join('\n');
  return IMAGE_PATTERNS.some((re) => re.test(text));
}

/** Splits a markdown table row into cells, ignoring pipes inside `code` and escaped pipes. */
export function splitRow(line) {
  const cells = [];
  let cell = '';
  let inCode = false;
  const row = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '\\' && row[i + 1] === '|') {
      cell += '|';
      i++;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function checkTestTable(lines, problems) {
  const rows = (lines || []).filter((l) => /^\s*\|/.test(l));
  if (rows.length < 2) {
    problems.push('Testing: the automated test status table is missing.');
    return;
  }
  const header = splitRow(rows[0]).map((c) => c.toLowerCase());
  let statusCol = header.findIndex((c) => /status|result/.test(c));
  if (statusCol < 0) statusCol = header.length - 1;
  const data = rows.slice(1).filter((r) => !/^\s*\|?\s*:?-{3,}/.test(r));
  if (data.length === 0) {
    problems.push('Testing: the automated test status table has no rows.');
    return;
  }
  const blank = data
    .map(splitRow)
    .filter((cells) => !(cells[statusCol] || '').trim())
    .map((cells) => cells[0] || '(unnamed row)');
  if (blank.length) {
    problems.push(
      `Testing: give every row of the automated test status table a status (pass / fail / skip / n/a). Empty: ${blank.join(', ')}.`,
    );
  }
}

function checkEnvironment(lines, problems) {
  if (!lines) {
    problems.push('Testing: the "### Environment" subsection is missing (OS, Node, KiCad).');
    return;
  }
  const missing = [];
  for (const label of ['OS', 'Node', 'KiCad']) {
    const re = new RegExp(`^\\s*[-*]?\\s*${label}\\b[^:]*:\\s*(.*)$`, 'i');
    const line = lines.find((l) => re.test(l));
    if (!line || !line.match(re)[1].trim()) missing.push(label);
  }
  if (missing.length) {
    problems.push(`Testing: fill in the environment you tested on. Missing: ${missing.join(', ')}.`);
  }
}

function checkManualLog(lines, srcChanged, problems) {
  if (!lines) {
    problems.push('Testing: the "### Manual test log" subsection is missing.');
    return;
  }
  const text = lines.join('\n');
  const content = contentLines(lines);
  if (/^\s*\$\s*<command>\s*$/m.test(text) || /^\s*<result>\s*$/m.test(text)) {
    problems.push(
      'Testing: the manual test log still holds the template placeholder (`$ <command>` / `<result>`). Paste the commands you ran and their output.',
    );
    return;
  }
  if (content.length === 0) {
    problems.push('Testing: the manual test log is empty.');
    return;
  }
  // Judge n/a by what was run: the first line that is not the sandbox label, read as the value
  // after a template label ("- Commands run and outcome: n/a: ..." is an n/a log). The sandbox
  // label counts only when it is all there is, so "Sandbox: n/a, a throwaway repo" followed by
  // real commands is not an n/a log.
  const runLines = content.filter((l) => !SANDBOX_LABEL.test(l));
  const value = (l) => l.replace(/^\s*[-*]\s*(sandbox variant|commands run)[^:]*:\s*/i, '');
  const first = value(runLines[0] ?? content[0]);
  const declaredNa = NA_ANY.test(first);
  if (declaredNa && srcChanged) {
    problems.push(
      'Testing: this PR changes src/, so the manual test log cannot be n/a. Run the CLI against the manual-tests sandbox and paste the commands and output.',
    );
  } else if (declaredNa && !NA_WITH_REASON.test(first)) {
    problems.push('Testing: a manual test log of "n/a" needs a reason ("n/a: <reason>").');
  } else if (!declaredNa && runLines.length === 0) {
    problems.push(
      'Testing: the manual test log names a sandbox but not what you ran. Paste the commands and their output.',
    );
  }
}

function checkVisualEvidence(lines, srcChanged, problems) {
  if (!lines) {
    problems.push('The "## Visual evidence" section is missing.');
    return;
  }
  if (hasImage(lines)) return;
  if (srcChanged) {
    problems.push(
      'Visual evidence: this PR changes src/, so add at least one image: a CLI screenshot of the changed behavior, or before and after renders for a schematic, layout or routing change. Drag the image into the PR description to upload it.',
    );
    return;
  }
  const content = contentLines(lines);
  if (content.length === 0 || !NA_WITH_REASON.test(content[0])) {
    problems.push(
      'Visual evidence: add an image, or, since this PR does not change src/, write "n/a: <reason>".',
    );
  }
}

function checkChecklist(section, problems) {
  if (!section) {
    problems.push('The "## Invariant checklist" section is missing.');
    return;
  }
  const items = section.lines
    .map((l) => l.match(/^\s*[-*]\s*\[([ xX])\]\s*(.*)$/))
    .filter(Boolean)
    .map((m) => ({ ticked: m[1] !== ' ', text: m[2] }));
  if (items.length === 0) {
    problems.push('The invariant checklist is empty (no "- [ ]" items found).');
    return;
  }
  const missing = [];
  const undecided = [];
  for (const [phrase, name] of INVARIANTS) {
    const item = items.find((i) => i.text.toLowerCase().includes(phrase));
    if (!item) {
      missing.push(name);
      continue;
    }
    if (!item.ticked && !NA_IN_LINE.test(item.text)) undecided.push(name);
  }
  if (missing.length) {
    problems.push(`Invariant checklist: these lines were deleted, restore them: ${missing.join('; ')}.`);
  }
  if (undecided.length) {
    problems.push(
      `Invariant checklist: tick each line this PR keeps, or end it with "N/A: <reason>". Undecided: ${undecided.join('; ')}.`,
    );
  }
}

/**
 * Lints a PR description.
 * @param {{ title?: string, body?: string, files?: string[] | null }} pr
 *   `files` is the list of changed paths, or null when it could not be fetched.
 * @returns {{ problems: string[], notes: string[], kind: 'feature' | 'release' | 'change' }}
 */
export function lintPullRequest({ title = '', body = '', files = null }) {
  const problems = [];
  const notes = [];
  const { stripped, sections } = parseSections(body);
  const kind = FEATURE_TITLE.test(title.trim())
    ? 'feature'
    : RELEASE_TITLE.test(title.trim())
      ? 'release'
      : 'change';

  let srcChanged;
  if (Array.isArray(files)) {
    srcChanged = files.some((f) => f.startsWith('src/'));
  } else {
    srcChanged = true;
    notes.push('Could not list the changed files, so the PR was checked as one that changes src/.');
  }

  if (/^\s*(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\s*$/im.test(stripped)) {
    problems.push('The "Closes #" line has no issue number. Add the number, or delete the line if there is no issue.');
  }

  const required = ['what', 'why', 'user-visible changes', 'testing'];
  if (kind !== 'release') required.push('docs');
  const label = {
    what: 'What',
    why: 'Why',
    'user-visible changes': 'User-visible changes',
    testing: 'Testing',
    docs: 'Docs',
  };
  for (const name of required) {
    const section = findSection(sections, name);
    if (!section) problems.push(`The "## ${label[name]}" section is missing.`);
    else if (!hasContent(section.lines)) problems.push(`The "## ${label[name]}" section is empty.`);
  }

  if (kind === 'feature') {
    const arch = findSection(sections, 'architecture');
    if (!arch || !hasContent(arch.lines)) {
      problems.push(
        'Architecture: this is a feature PR ("feat" title), so describe where it sits in the architecture: components and their layer, the flow, and new boundaries (dependencies, subprocesses, network, config, agent tools).',
      );
    } else if (NA_ANY.test(contentLines(arch.lines)[0])) {
      problems.push('Architecture: a feature PR cannot mark the architecture section n/a.');
    }
  }

  const testing = findSection(sections, 'testing');
  if (testing) {
    checkTestTable(findSub(testing, 'automated') || testing.lines, problems);
    if (kind !== 'release') {
      checkEnvironment(findSub(testing, 'environment'), problems);
      checkManualLog(findSub(testing, 'manual'), srcChanged, problems);
    }
  }

  if (kind !== 'release' || srcChanged) {
    checkVisualEvidence(findSection(sections, 'visual evidence')?.lines, srcChanged, problems);
  }
  if (kind !== 'release') {
    checkChecklist(findSection(sections, 'invariant checklist'), problems);
  }

  return { problems, notes, kind };
}

export function formatReport({ problems, notes }) {
  const lines = [REPORT_MARKER];
  if (problems.length) {
    lines.push('**PR lint failed: the description does not follow the template.**', '');
    for (const p of problems) lines.push(`- ${p}`);
    lines.push(
      '',
      'See `.github/pull_request_template.md` and the "Opening a pull request" section of CONTRIBUTING.md. Edit the description and this check runs again.',
    );
  } else {
    lines.push('**PR lint passed: the description follows the template.**');
  }
  for (const n of notes) lines.push('', `_Note: ${n}_`);
  lines.push('', 'This check verifies presence, not truth: a reviewer still confirms the content is honest.');
  return lines.join('\n');
}

function main() {
  let files = null;
  const filesPath = process.env.PR_FILES;
  if (filesPath && fs.existsSync(filesPath)) {
    files = fs
      .readFileSync(filesPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }
  const result = lintPullRequest({
    title: process.env.PR_TITLE || '',
    body: process.env.PR_BODY || '',
    files,
  });
  const report = formatReport(result);
  const status = result.problems.length ? 'fail' : 'pass';

  if (process.env.GITHUB_OUTPUT) {
    const delim = `PR_LINT_${randomBytes(8).toString('hex')}`;
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${status}\nreport<<${delim}\n${report}\n${delim}\n`);
  }
  if (status === 'fail') {
    console.error('PR description does not follow the template:\n');
    for (const p of result.problems) console.error(`  - ${p}`);
  } else {
    console.log('PR description follows the template.');
  }
  for (const n of result.notes) console.log(`Note: ${n}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
