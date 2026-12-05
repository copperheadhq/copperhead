import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Parse raw stdout from `copperhead --json check` into a CheckResult object.
 * Returns null if stdout is empty or not a JSON object with a boolean `ok`.
 */
export function parseCheckJson(rawStdout) {
  const trimmed = String(rawStdout ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function boolOrSkipped(section) {
  if (section === null || section === undefined) return 'skipped';
  return section.ok ? 'true' : 'false';
}

/**
 * Map a CheckResult object to flat string key/value pairs for GITHUB_OUTPUT.
 */
export function extractOutputs(result, resultJsonPath = '') {
  const drc = result.drc ?? null;
  const score = result.legibility?.score ?? null;
  return {
    ok: String(Boolean(result.ok)),
    'erc-ok': boolOrSkipped(result.erc),
    'erc-violations': String(result.erc?.violations ?? 0),
    'drc-ok': boolOrSkipped(drc),
    'drc-violations': String(drc?.violations ?? 0),
    'drc-unrouted': String(drc?.unrouted ?? 0),
    'drc-intrinsic': String(drc?.intrinsic ?? 0),
    'drc-stale-fills': String(Boolean(drc?.fills?.stale)),
    'drift-ok': String(Boolean(result.drift?.ok)),
    'drift-mismatches': String(result.drift?.mismatches?.length ?? 0),
    'openspec-ok': boolOrSkipped(result.openspec),
    'constraints-ok': String(Boolean(result.constraints?.ok ?? true)),
    'legibility-score': score && typeof score.composite === 'number' ? String(score.composite) : '',
    'result-json': resultJsonPath,
  };
}

function plural(count, singular, pluralWord = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

function escapeCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatDrcDetails(drc) {
  if (!drc) return 'no board configured';
  const parts = [plural(drc.violations ?? 0, 'violation')];
  if (drc.unrouted) parts.push(`${drc.unrouted} unrouted`);
  if (drc.intrinsic) parts.push(`${drc.intrinsic} intrinsic`);
  if (drc.fills?.stale) parts.push('stale pour fills');
  return parts.join(', ');
}

/**
 * Render a GitHub Job Summary in Markdown for a parsed CheckResult.
 */
export function formatStepSummary(result, options = {}) {
  const repoLabel = options.repoPath && options.repoPath !== '.' ? ` (\`${options.repoPath}\`)` : '';
  const statusWord = result.ok ? 'Passed' : 'Failed';
  const lines = [
    `## Copperhead Hardware Check: ${statusWord}${repoLabel}`,
    '',
    '| Check | Status | Details |',
    '| --- | --- | --- |',
  ];

  const ercStatus = result.erc === null ? 'Skipped' : result.erc.ok ? 'Pass' : 'Fail';
  const ercDetails = result.erc === null ? 'no schematic configured' : plural(result.erc.violations ?? 0, 'violation');
  lines.push(`| ERC | ${ercStatus} | ${escapeCell(ercDetails)} |`);

  const drcStatus = result.drc === null ? 'Skipped' : result.drc.ok ? 'Pass' : 'Fail';
  lines.push(`| DRC | ${drcStatus} | ${escapeCell(formatDrcDetails(result.drc))} |`);

  const driftCount = result.drift?.mismatches?.length ?? 0;
  const driftStatus = result.drift?.ok ? 'Pass' : 'Fail';
  lines.push(`| Doc drift | ${driftStatus} | ${escapeCell(plural(driftCount, 'mismatch', 'mismatches'))} |`);

  const constraintCount = result.constraints?.violations?.length ?? 0;
  const constraintStatus = (result.constraints?.ok ?? true) ? 'Pass' : 'Fail';
  lines.push(`| Constraints | ${constraintStatus} | ${escapeCell(plural(constraintCount, 'violation'))} |`);

  const openspecStatus = result.openspec === null ? 'Skipped' : result.openspec.ok ? 'Pass' : 'Fail';
  const openspecDetails = result.openspec === null ? 'no openspec/config.yaml' : result.openspec.ok ? 'valid' : 'validation failed';
  lines.push(`| OpenSpec | ${openspecStatus} | ${escapeCell(openspecDetails)} |`);

  const legibilityStatus = result.legibility?.score ? 'Advisory' : 'Skipped';
  const legibilityDetails = result.legibility?.score
    ? (() => {
        const s = result.legibility.score;
        const c = result.legibility.counts ?? { error: 0, advisory: 0 };
        const cap = s.cap?.reason ? `, capped: ${s.cap.reason}` : '';
        return `${s.composite}/100 (${c.error ?? 0} error, ${c.advisory ?? 0} advisory${cap})`;
      })()
    : 'no schematic configured';
  lines.push(`| Legibility | ${legibilityStatus} | ${escapeCell(legibilityDetails)} |`);

  if (driftCount > 0) {
    lines.push('', '### Drift mismatches', '');
    for (const m of result.drift.mismatches) {
      lines.push(`- \`${m.doc}\` claims \`${m.claim}\`, actual is \`${m.actual}\``);
    }
  }

  if (constraintCount > 0) {
    lines.push('', '### Constraint violations', '');
    for (const v of result.constraints.violations) {
      lines.push(`- \`${v.key}\`: ${v.description} (source: \`${v.source}\`)`);
    }
  }

  if (result.openspec && !result.openspec.ok && result.openspec.detail) {
    lines.push('', '### OpenSpec validation failure', '', '```text', result.openspec.detail.trim(), '```');
  }

  const fills = result.drc?.fills;
  if (fills && (fills.stale || fills.unfilled?.length || fills.notChecked)) {
    lines.push('', '### Copper pour fills', '');
    if (fills.stale) {
      lines.push(
        `- Pour fills are stale: refreshing clears ${plural(fills.staleAccountsFor ?? 0, 'DRC finding')} (${(fills.staleZones ?? []).join(', ')}). Refill zones in KiCad and save.`,
      );
    }
    if (fills.unfilled?.length) {
      lines.push(`- Unfilled pours (no fill data): ${fills.unfilled.join(', ')}`);
    }
    if (fills.notChecked) {
      lines.push(`- Pour fills were not checked: ${fills.notChecked}`);
    }
  }

  if (result.drift?.warning) {
    lines.push('', `> **Warning:** ${result.drift.warning}`);
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Render a failure summary when `copperhead --json check` fails before emitting JSON
 * (for example, missing `kicad-cli` or invalid repository path).
 */
export function formatFailureSummary(exitCode, stderrText, stdoutText = '') {
  const detail = [stderrText, stdoutText]
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .join('\n');
  const lines = [
    '## Copperhead Hardware Check: Error',
    '',
    `\`copperhead --json check\` exited with code ${exitCode} without returning a JSON check report.`,
  ];
  if (detail) {
    lines.push('', '```text', detail, '```');
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Append key/value pairs to a GitHub Actions output file (`GITHUB_OUTPUT`).
 */
export function writeGithubOutput(outputFile, outputs) {
  if (!outputFile) return;
  const chunks = [];
  for (const [key, rawValue] of Object.entries(outputs)) {
    const value = String(rawValue ?? '');
    if (!value.includes('\n') && !value.includes('\r')) {
      chunks.push(`${key}=${value}\n`);
    } else {
      const normalized = value.replace(/\r\n/g, '\n');
      const delim = `__COPPERHEAD_${randomBytes(6).toString('hex')}__`;
      chunks.push(`${key}<<${delim}\n${normalized}\n${delim}\n`);
    }
  }
  appendFileSync(outputFile, chunks.join(''), 'utf8');
}

function resolveRunnerCommand(options) {
  if (options.command) {
    return { command: options.command, prefixArgs: options.prefixArgs ?? [], shell: false };
  }
  if (options.copperheadVersion === 'local') {
    const cliPath = path.join(options.actionPath ?? process.cwd(), 'dist', 'cli.js');
    return { command: process.execPath, prefixArgs: [cliPath], shell: false };
  }
  if (process.platform === 'win32') {
    return { command: 'copperhead.cmd', prefixArgs: [], shell: true };
  }
  return { command: 'copperhead', prefixArgs: [], shell: false };
}

function errorOutputs() {
  return {
    ok: 'false',
    'erc-ok': 'skipped',
    'erc-violations': '0',
    'drc-ok': 'skipped',
    'drc-violations': '0',
    'drc-unrouted': '0',
    'drc-intrinsic': '0',
    'drc-stale-fills': 'false',
    'drift-ok': 'false',
    'drift-mismatches': '0',
    'openspec-ok': 'skipped',
    'constraints-ok': 'false',
    'legibility-score': '',
    'result-json': '',
  };
}

function recordErrorResult(options, stepSummaryEnabled, exitCode, stderrText, stdoutText) {
  const summary = formatFailureSummary(exitCode, stderrText, stdoutText);
  const outputs = errorOutputs();
  writeGithubOutput(options.githubOutput ?? process.env.GITHUB_OUTPUT, outputs);
  const summaryFile = options.githubStepSummary ?? process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryEnabled && summaryFile) appendFileSync(summaryFile, summary, 'utf8');
  return { exitCode: exitCode || 1, outputs, summary, parsed: null, stderr: stderrText };
}

/**
 * Execute `copperhead --json --repo <repoPath> check`, record GitHub Action outputs,
 * and write `$GITHUB_STEP_SUMMARY` when enabled.
 */
export function runActionCheck(options = {}) {
  const repoPath = options.repoPath || '.';
  const stepSummaryEnabled = options.stepSummary !== false && options.stepSummary !== 'false';
  const tempDir = options.tempDir || process.env.RUNNER_TEMP || os.tmpdir();
  const resultJsonPath = options.resultJsonPath || path.join(tempDir, 'copperhead-check.json');

  const { command, prefixArgs, shell } = resolveRunnerCommand(options);
  const args = [...prefixArgs, '--json', '--repo', repoPath, 'check'];
  const child = spawnSync(command, args, {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    encoding: 'utf8',
    shell,
  });

  if (child.error) {
    return recordErrorResult(options, stepSummaryEnabled, 1, child.error.message, '');
  }

  const exitCode = typeof child.status === 'number' ? child.status : 1;
  const stdoutText = child.stdout ?? '';
  const stderrText = child.stderr ?? '';
  const parsed = parseCheckJson(stdoutText);

  if (parsed) {
    mkdirSync(path.dirname(resultJsonPath), { recursive: true });
    writeFileSync(resultJsonPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    const outputs = extractOutputs(parsed, resultJsonPath);
    const summary = formatStepSummary(parsed, { repoPath });

    writeGithubOutput(options.githubOutput ?? process.env.GITHUB_OUTPUT, outputs);
    const summaryFile = options.githubStepSummary ?? process.env.GITHUB_STEP_SUMMARY;
    if (stepSummaryEnabled && summaryFile) appendFileSync(summaryFile, summary, 'utf8');

    return { exitCode: parsed.ok ? exitCode : exitCode || 1, outputs, summary, parsed, stderr: stderrText };
  }

  return recordErrorResult(options, stepSummaryEnabled, exitCode, stderrText, stdoutText);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  const res = runActionCheck({
    repoPath: process.env.INPUT_REPO_PATH || '.',
    copperheadVersion: process.env.INPUT_COPPERHEAD_VERSION || 'latest',
    actionPath: process.env.ACTION_PATH || process.cwd(),
    stepSummary: process.env.INPUT_STEP_SUMMARY ?? 'true',
  });
  process.stdout.write(res.summary);
  if (res.stderr && res.stderr.trim()) {
    process.stderr.write(`${res.stderr.trim()}\n`);
  }
  process.exit(res.exitCode);
}
