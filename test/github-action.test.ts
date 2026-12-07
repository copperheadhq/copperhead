import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_SUMMARY_DETAILS_BYTES,
  extractOutputs,
  formatFailureSummary,
  formatStepSummary,
  parseCheckJson,
  resolveRunnerCommand,
  runActionCheck,
  truncateDetailsForSummary,
  writeGithubOutput,
} from '../scripts/github-action-check.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const basePassResult = {
  ok: true,
  erc: { ok: true, violations: 0 },
  drc: {
    ok: true,
    violations: 0,
    unrouted: 0,
    intrinsic: 0,
    fills: { stale: false, staleAccountsFor: 0, staleZones: [], unfilled: [] },
  },
  drift: { ok: true, mismatches: [] },
  openspec: { ok: true, detail: '' },
  constraints: { ok: true, violations: [] },
  legibility: {
    findings: [],
    counts: { error: 0, advisory: 2 },
    skipped: [],
    disabled: [],
    suppressed: [],
    score: { composite: 88, metrics: [], style: { composite: 91, metrics: [] }, cap: null, legibility: { error: 0, advisory: 2 } },
  },
};

function writeStubConfig(repoDir: string) {
  mkdirSync(path.join(repoDir, '.copperhead'), { recursive: true });
  writeFileSync(
    path.join(repoDir, '.copperhead', 'config.json'),
    JSON.stringify({ schematic: 'hardware/board.kicad_sch', board: 'hardware/board.kicad_pcb' }),
    'utf8',
  );
}

describe('action.yml and reusable workflow contracts', () => {
  it('defines composite action.yml with expected inputs, outputs, KiCad/OpenSpec setup, and safe env passing', () => {
    const raw = readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    expect(raw).toContain('using: composite');

    for (const input of [
      'repo-path:',
      'kicad-version:',
      'copperhead-version:',
      'node-version:',
      'install-kicad:',
      'install-symbols:',
      'seed-fp-lib-table:',
      'step-summary:',
      'require-hardware:',
      'install-openspec:',
      'openspec-version:',
      'working-directory:',
    ]) {
      expect(raw, input).toContain(input);
    }

    for (const output of [
      'ok',
      'erc-ok',
      'erc-violations',
      'drc-ok',
      'drc-violations',
      'drc-unrouted',
      'drc-intrinsic',
      'drc-stale-fills',
      'drift-ok',
      'drift-mismatches',
      'openspec-ok',
      'constraints-ok',
      'legibility-score',
      'result-json',
    ]) {
      expect(raw, output).toContain(`value: \${{ steps.check.outputs.${output} }}`);
    }

    // KiCad PPA + fp-lib-table seeding + OpenSpec setup
    expect(raw).toContain('ppa:kicad/kicad-${KICAD_SERIES}-releases');
    expect(raw).toContain('APT::Architecture-Variants=amd64');
    expect(raw).toContain('kicad-footprints');
    expect(raw).toContain('/usr/share/kicad/template/fp-lib-table');
    expect(raw).toContain('@fission-ai/openspec@${INPUT_OPENSPEC_VERSION}');
    expect(raw).toContain('scripts/github-action-check.mjs');

    // Never interpolate ${{ inputs.* }} directly inside shell run: blocks
    const expectedRunCount = (raw.match(/^\s*run:\s*\|/gm) ?? []).length;
    const runBlocks = [...raw.matchAll(/^\s*run:\s*\|\r?\n([\s\S]*?)(?=^\s*(?:- name:|outputs:|runs:)|(?![\s\S]))/gm)];
    expect(runBlocks).toHaveLength(expectedRunCount);
    for (const [, block] of runBlocks) {
      expect(block).not.toMatch(/\$\{\{\s*inputs\./);
    }
  });

  it('defines reusable workflow check-reusable.yml with workflow_call, OpenSpec/hardware inputs, and outputs', () => {
    const raw = readFileSync(path.join(ROOT, '.github', 'workflows', 'check-reusable.yml'), 'utf8');
    expect(raw).toContain('workflow_call:');
    expect(raw).toContain('contents: read');
    expect(raw).toContain('uses: ./.copperhead-action');
    for (const input of ['require-hardware:', 'install-openspec:', 'openspec-version:', 'action-ref:']) {
      expect(raw, input).toContain(input);
    }
    for (const output of ['ok', 'erc-ok', 'drc-ok', 'drift-ok', 'legibility-score']) {
      expect(raw).toContain(`steps.copperhead.outputs.${output}`);
    }
  });
});

describe('github-action-check helpers', () => {
  it('parses valid CheckResult JSON and rejects invalid payloads', () => {
    expect(parseCheckJson(JSON.stringify(basePassResult))).toEqual(basePassResult);
    expect(parseCheckJson('')).toBeNull();
    expect(parseCheckJson('not json')).toBeNull();
    expect(parseCheckJson('{"hello":"world"}')).toBeNull();
  });

  it('extracts flat outputs for passing and skipped results', () => {
    expect(extractOutputs(basePassResult, '/tmp/out.json')).toEqual({
      ok: 'true',
      'erc-ok': 'true',
      'erc-violations': '0',
      'drc-ok': 'true',
      'drc-violations': '0',
      'drc-unrouted': '0',
      'drc-intrinsic': '0',
      'drc-stale-fills': 'false',
      'drift-ok': 'true',
      'drift-mismatches': '0',
      'openspec-ok': 'true',
      'constraints-ok': 'true',
      'legibility-score': '88',
      'result-json': '/tmp/out.json',
    });

    const skipped = {
      ok: true,
      erc: null,
      drc: null,
      drift: { ok: true, mismatches: [] },
      openspec: null,
      constraints: { ok: true, violations: [] },
      legibility: {
        findings: [],
        counts: { error: 0, advisory: 0 },
        skipped: [],
        disabled: [],
        suppressed: [],
        score: null,
      },
    };
    expect(extractOutputs(skipped)).toMatchObject({
      ok: 'true',
      'erc-ok': 'skipped',
      'drc-ok': 'skipped',
      'openspec-ok': 'skipped',
      'legibility-score': '',
    });
  });

  it('renders Markdown job summary for passing, failing, and skipped checks', () => {
    const passMd = formatStepSummary(basePassResult);
    expect(passMd).toContain('## Copperhead Hardware Check: Passed');
    expect(passMd).toContain('| ERC | Pass | 0 violations |');
    expect(passMd).toContain('| Legibility | Advisory | 88/100 (0 error, 2 advisory) |');

    const failResult = {
      ok: false,
      erc: { ok: false, violations: 2 },
      drc: {
        ok: false,
        violations: 3,
        unrouted: 1,
        intrinsic: 1,
        fills: { stale: true, staleAccountsFor: 2, staleZones: ['GND'], unfilled: ['PWR'] },
      },
      drift: {
        ok: false,
        mismatches: [{ doc: 'BOM.md', claim: 'R1 value 47k', actual: 'R1 value 10k' }],
        warning: 'schematic has zero symbols | verify checkout',
      },
      openspec: { ok: false, detail: 'missing proposal\nline 2' },
      constraints: {
        ok: false,
        violations: [{ key: 'gpio0_boot', description: 'GPIO0 must stay free', source: 'SPEC.md' }],
      },
      legibility: {
        findings: [],
        counts: { error: 1, advisory: 0 },
        skipped: [],
        disabled: [],
        suppressed: [],
        score: {
          composite: 40,
          metrics: [],
          style: { composite: 50, metrics: [] },
          cap: { appliedAt: 40, reason: 'error legibility finding' },
          legibility: { error: 1, advisory: 0 },
        },
      },
    };

    const failMd = formatStepSummary(failResult, { repoPath: 'boards/rev-b' });
    expect(failMd).toContain('## Copperhead Hardware Check: Failed (`boards/rev-b`)');
    expect(failMd).toContain('| ERC | Fail | 2 violations |');
    expect(failMd).toContain('| DRC | Fail | 3 violations, 1 unrouted, 1 intrinsic, stale pour fills |');
    expect(failMd).toContain('### Drift mismatches');
    expect(failMd).toContain('`BOM.md` claims `R1 value 47k`, actual is `R1 value 10k`');
    expect(failMd).toContain('### Constraint violations');
    expect(failMd).toContain('`gpio0_boot`: GPIO0 must stay free (source: `SPEC.md`)');
    expect(failMd).toContain('### OpenSpec validation failure');
    expect(failMd).toContain('### Copper pour fills');
    expect(failMd).toContain('refreshing clears 2 DRC findings (GND)');
    expect(failMd).toContain('Unfilled pours (no fill data): PWR');
    expect(failMd).toContain('> **Warning:** schematic has zero symbols | verify checkout');
    expect(failMd).toContain('40/100 (1 error, 0 advisory, capped: error legibility finding)');

    const notCheckedMd = formatStepSummary({
      ...basePassResult,
      drc: {
        ...basePassResult.drc,
        fills: {
          stale: false,
          staleAccountsFor: 0,
          staleZones: [],
          unfilled: [],
          notChecked: 'kicad-cli missing',
        },
      },
    });
    expect(notCheckedMd).toContain('### Copper pour fills');
    expect(notCheckedMd).toContain('- Pour fills were not checked: kicad-cli missing');

    const pipeCellMd = formatStepSummary({
      ...failResult,
      legibility: {
        ...failResult.legibility,
        score: {
          ...failResult.legibility.score,
          cap: { appliedAt: 40, reason: 'error | legibility finding' },
        },
      },
    });
    expect(pipeCellMd).toContain('| Legibility | Advisory | 40/100 (1 error, 0 advisory, capped: error \\| legibility finding) |');
  });

  it('resolves runner commands for explicit command, local checkout, win32, and unix', () => {
    expect(resolveRunnerCommand({ command: '/usr/bin/custom', prefixArgs: ['--flag'] })).toEqual({
      command: '/usr/bin/custom',
      prefixArgs: ['--flag'],
      shell: false,
    });
    expect(
      resolveRunnerCommand({ copperheadVersion: 'local', actionPath: '/tmp/action-root' }),
    ).toEqual({
      command: process.execPath,
      prefixArgs: [path.join('/tmp/action-root', 'dist', 'cli.js')],
      shell: false,
    });
    expect(resolveRunnerCommand({}, 'win32')).toEqual({
      command: 'copperhead.cmd',
      prefixArgs: [],
      shell: true,
    });
    expect(resolveRunnerCommand({}, 'linux')).toEqual({
      command: 'copperhead',
      prefixArgs: [],
      shell: false,
    });
  });

  it('caps large failureDetails in the step summary below 1 MiB at a line break', () => {
    const line = '[clearance] Track U1-pad1 to GND (0.12mm < 0.20mm) at (102.5, 48.0)\n';
    const bigDetails = line.repeat(Math.ceil((2 * 1024 * 1024) / Buffer.byteLength(line, 'utf8')));
    expect(Buffer.byteLength(bigDetails, 'utf8')).toBeGreaterThan(2 * 1024 * 1024);

    const cut = truncateDetailsForSummary(bigDetails);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.text, 'utf8')).toBeLessThanOrEqual(MAX_SUMMARY_DETAILS_BYTES);
    expect(cut.text.split('\n').every((l) => l === line.trimEnd())).toBe(true);

    const summary = formatStepSummary(
      { ...basePassResult, ok: false, drc: { ...basePassResult.drc, ok: false, violations: 5200 } },
      { failureDetails: bigDetails },
    );
    expect(Buffer.byteLength(summary, 'utf8')).toBeLessThan(1024 * 1024);
    expect(summary).toContain('## Copperhead Hardware Check: Failed');
    expect(summary).toContain('| DRC | Fail | 5200 violations |');
    expect(summary).toContain('Output truncated to 64 KiB in this summary; the full output is in the job log.');

    // UTF-8 multi-byte boundary safety
    const multiByte = `${'✓'.repeat(30)}\nnext line`;
    const smallCut = truncateDetailsForSummary(multiByte, 10);
    expect(smallCut.truncated).toBe(true);
    expect(smallCut.text).not.toContain('\uFFFD');
  });

  it('formats preflight errors and explicit leadText cleanly', () => {
    const md = formatFailureSummary(1, 'kicad-cli not found on PATH');
    expect(md).toContain('## Copperhead Hardware Check: Error');
    expect(md).toContain('exited with code 1');
    expect(md).toContain('kicad-cli not found on PATH');

    const customLeadMd = formatFailureSummary(
      1,
      'spawnSync copperhead EACCES',
      '',
      'Error',
      'Custom preflight lead text.',
    );
    expect(customLeadMd).toContain('Custom preflight lead text.');
    expect(customLeadMd).not.toContain('without returning a JSON check report');
  });

  it('writes single-line and multiline outputs to GITHUB_OUTPUT', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-gh-out-'));
    try {
      const outPath = path.join(dir, 'output.txt');
      writeGithubOutput(outPath, {
        ok: 'true',
        multi: 'line1\nline2',
      });
      const content = readFileSync(outPath, 'utf8');
      expect(content).toContain('ok=true\n');
      expect(content).toMatch(/multi<<__COPPERHEAD_[0-9a-f]+__\nline1\nline2\n__COPPERHEAD_[0-9a-f]+__\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runActionCheck integration with stubbed CLI', () => {
  function writeStubCli(dir: string, scriptBody: string) {
    const stubPath = path.join(dir, 'stub-cli.mjs');
    writeFileSync(stubPath, scriptBody, 'utf8');
    return stubPath;
  }

  it('writes outputs, result JSON, and summary on a passing check', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-pass-'));
    try {
      const repoDir = path.join(dir, 'hardware-repo');
      writeStubConfig(repoDir);
      const stub = writeStubCli(
        dir,
        `console.log(${JSON.stringify(JSON.stringify(basePassResult))}); process.exit(0);`,
      );
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');
      const jsonFile = path.join(dir, 'check.json');

      const res = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        repoPath: 'hardware-repo',
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        resultJsonPath: jsonFile,
      });

      expect(res.exitCode).toBe(0);
      expect(res.outputs.ok).toBe('true');
      expect(res.outputs['legibility-score']).toBe('88');
      expect(readFileSync(outputFile, 'utf8')).toContain(`result-json=${jsonFile}`);
      expect(readFileSync(summaryFile, 'utf8')).toContain('## Copperhead Hardware Check: Passed (`hardware-repo`)');
      expect(JSON.parse(readFileSync(jsonFile, 'utf8'))).toEqual(basePassResult);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when .copperhead/config.json is missing unless require-hardware is false', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-no-cfg-'));
    try {
      const repoDir = path.join(dir, 'uninitialized-board');
      mkdirSync(repoDir, { recursive: true });
      const stub = writeStubCli(
        dir,
        `console.log(${JSON.stringify(JSON.stringify({ ...basePassResult, erc: null, drc: null }))}); process.exit(0);`,
      );
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');

      const denied = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        repoPath: 'uninitialized-board',
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        tempDir: dir,
      });

      expect(denied.exitCode).toBe(1);
      expect(denied.outputs.ok).toBe('false');
      expect(denied.summary).toContain('copperhead init');
      expect(readFileSync(outputFile, 'utf8')).toContain('ok=false\n');

      const allowed = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        repoPath: 'uninitialized-board',
        requireHardware: 'false',
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        tempDir: dir,
      });

      expect(allowed.exitCode).toBe(0);
      expect(allowed.outputs.ok).toBe('true');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when config.json exists but both ERC and DRC were skipped', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-no-hw-'));
    try {
      const repoDir = path.join(dir, 'empty-cfg');
      writeStubConfig(repoDir);
      const stub = writeStubCli(
        dir,
        `console.log(${JSON.stringify(JSON.stringify({ ...basePassResult, erc: null, drc: null }))}); process.exit(0);`,
      );
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');

      const res = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        repoPath: 'empty-cfg',
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        tempDir: dir,
      });

      expect(res.exitCode).toBe(1);
      expect(res.outputs.ok).toBe('false');
      expect(res.summary).toContain('## Copperhead Hardware Check: Failed');
      expect(res.summary).toContain('### Missing hardware configuration');
      expect(JSON.parse(readFileSync(res.outputs['result-json'], 'utf8')).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes distinct report files across multiple checks in the same tempDir', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-multi-'));
    try {
      const repoA = path.join(dir, 'board-a');
      const repoB = path.join(dir, 'board-b');
      writeStubConfig(repoA);
      writeStubConfig(repoB);

      const stubA = writeStubCli(
        dir,
        `console.log(${JSON.stringify(JSON.stringify(basePassResult))}); process.exit(0);`,
      );
      const failingB = { ...basePassResult, ok: false, erc: { ok: false, violations: 2 } };
      const stubB = path.join(dir, 'stub-cli-b.mjs');
      writeFileSync(
        stubB,
        `if (process.argv.includes('--json')) { console.log(${JSON.stringify(JSON.stringify(failingB))}); } else { console.log('ERC FAIL: [lib_symbol_mismatch] R1, R2'); } process.exit(1);`,
        'utf8',
      );

      const resA = runActionCheck({
        command: process.execPath,
        prefixArgs: [stubA],
        cwd: dir,
        repoPath: 'board-a',
        tempDir: dir,
      });
      const resB = runActionCheck({
        command: process.execPath,
        prefixArgs: [stubB],
        cwd: dir,
        repoPath: 'board-b',
        tempDir: dir,
      });

      expect(resA.outputs['result-json']).not.toBe(resB.outputs['result-json']);
      expect(JSON.parse(readFileSync(resA.outputs['result-json'], 'utf8')).ok).toBe(true);
      expect(JSON.parse(readFileSync(resB.outputs['result-json'], 'utf8')).ok).toBe(false);
      expect(JSON.parse(readFileSync(resB.outputs['result-json'], 'utf8')).erc.violations).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propagates failure exit code and details when check returns ok: false', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-fail-'));
    try {
      writeStubConfig(dir);
      const failing = {
        ...basePassResult,
        ok: false,
        erc: { ok: false, violations: 1 },
      };
      const stub = writeStubCli(
        dir,
        [
          `if (process.argv.includes('--json')) {`,
          `  console.log(${JSON.stringify(JSON.stringify(failing))});`,
          `} else {`,
          `  console.log('ERC FAIL (1 violation):\\n  [pin_not_connected] U1 pin 3');`,
          `}`,
          `process.exit(1);`,
        ].join('\n'),
      );
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');

      const res = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        tempDir: dir,
      });

      expect(res.exitCode).toBe(1);
      expect(res.outputs.ok).toBe('false');
      expect(res.outputs['erc-ok']).toBe('false');
      expect(res.outputs['erc-violations']).toBe('1');
      expect(readFileSync(outputFile, 'utf8')).toContain('ok=false\n');
      const summaryText = readFileSync(summaryFile, 'utf8');
      expect(summaryText).toContain('| ERC | Fail | 1 violation |');
      expect(summaryText).toContain('<details>');
      expect(summaryText).toContain('ERC / DRC violation details');
      expect(summaryText).toContain('[pin_not_connected] U1 pin 3');
      expect(res.stderr).toContain('[pin_not_connected] U1 pin 3');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fetches human-readable details on DRC failure and skips second run on drift-only failure', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-drc-drift-'));
    try {
      writeStubConfig(dir);
      const drcFailing = {
        ...basePassResult,
        ok: false,
        drc: {
          ...basePassResult.drc,
          ok: false,
          violations: 2,
          unrouted: 1,
        },
      };
      const drcStub = path.join(dir, 'drc-stub.mjs');
      writeFileSync(
        drcStub,
        [
          `if (process.argv.includes('--json')) {`,
          `  console.log(${JSON.stringify(JSON.stringify(drcFailing))});`,
          `} else {`,
          `  console.log('DRC FAIL (2 violations):\\n  [clearance] Track U1-pad1 to GND');`,
          `}`,
          `process.exit(1);`,
        ].join('\n'),
        'utf8',
      );
      const drcRes = runActionCheck({
        command: process.execPath,
        prefixArgs: [drcStub],
        cwd: dir,
        tempDir: dir,
      });
      expect(drcRes.exitCode).toBe(1);
      expect(drcRes.outputs['drc-ok']).toBe('false');
      expect(drcRes.summary).toContain('<details>');
      expect(drcRes.summary).toContain('[clearance] Track U1-pad1 to GND');
      expect(drcRes.stderr).toContain('[clearance] Track U1-pad1 to GND');

      const driftOnly = {
        ...basePassResult,
        ok: false,
        drift: {
          ok: false,
          mismatches: [{ doc: 'BOM.md', claim: 'R1 10k', actual: 'R1 47k' }],
        },
      };
      const countFile = path.join(dir, 'drift-count.txt');
      const driftStub = path.join(dir, 'drift-stub.mjs');
      writeFileSync(
        driftStub,
        [
          `import { appendFileSync } from 'node:fs';`,
          `appendFileSync(${JSON.stringify(countFile)}, process.argv.slice(2).join(' ') + '\\n', 'utf8');`,
          `console.log(${JSON.stringify(JSON.stringify(driftOnly))});`,
          `process.exit(1);`,
        ].join('\n'),
        'utf8',
      );
      const driftRes = runActionCheck({
        command: process.execPath,
        prefixArgs: [driftStub],
        cwd: dir,
        tempDir: dir,
      });
      expect(driftRes.exitCode).toBe(1);
      expect(driftRes.outputs['drift-ok']).toBe('false');
      expect(driftRes.summary).not.toContain('<details>');
      expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles passing JSON check reports larger than 1 MiB across console.log + process.exit(0) without pipe truncation', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-large-'));
    try {
      writeStubConfig(dir);
      const countFile = path.join(dir, 'invocations.txt');
      const findings = Array.from({ length: 4000 }, (_, i) => ({
        ruleId: 'silkscreen-overlap',
        severity: 'advisory',
        surface: 'pcb',
        message: `Advisory legibility finding #${i} with extra deterministic padding text for size`,
        location: { x: 100 + (i % 50), y: 200 + Math.floor(i / 50), ref: `R${i + 1}` },
      }));
      const largePass = {
        ...basePassResult,
        legibility: {
          ...basePassResult.legibility,
          findings,
          counts: { error: 0, advisory: findings.length },
          score: {
            ...basePassResult.legibility.score,
            legibility: { error: 0, advisory: findings.length },
          },
        },
      };
      const payload = JSON.stringify(largePass, null, 2);
      expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(1024 * 1024);

      const payloadPath = path.join(dir, 'large-pass.json');
      writeFileSync(payloadPath, payload, 'utf8');
      // Match src/cli.ts:169-170 (`console.log(...); process.exit(0);`), where a pipe can drop unflushed stdout.
      const stub = writeStubCli(
        dir,
        [
          `import { appendFileSync, readFileSync } from 'node:fs';`,
          `appendFileSync(${JSON.stringify(countFile)}, process.argv.slice(2).join(' ') + '\\n', 'utf8');`,
          `console.log(readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));`,
          `process.exit(0);`,
        ].join('\n'),
      );

      const res = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        tempDir: dir,
      });

      expect(res.exitCode).toBe(0);
      expect(res.outputs.ok).toBe('true');
      expect(res.parsed?.legibility?.findings).toHaveLength(4000);
      expect(() => readFileSync(`${res.outputs['result-json']}.stdout`, 'utf8')).toThrow();
      const invocations = readFileSync(countFile, 'utf8').trim().split('\n');
      expect(invocations).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('notes in the summary when the follow-up violation-details check fails to spawn', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-detail-err-'));
    try {
      writeStubConfig(dir);
      const failing = {
        ...basePassResult,
        ok: false,
        erc: { ok: false, violations: 1 },
      };
      const stub = writeStubCli(
        dir,
        `console.log(${JSON.stringify(JSON.stringify(failing))}); process.exit(1);`,
      );
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');

      let spawnCalls = 0;
      const res = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        tempDir: dir,
        spawnSync: (cmd, args, opts) => {
          spawnCalls++;
          if (spawnCalls === 1) return spawnSync(cmd, args, opts);
          return {
            pid: 0,
            output: [null, '', ''],
            stdout: '',
            stderr: '',
            status: null,
            signal: null,
            error: Object.assign(new Error('spawnSync copperhead ENOENT'), { code: 'ENOENT' }),
          };
        },
      });

      expect(spawnCalls).toBe(2);
      expect(res.exitCode).toBe(1);
      expect(res.outputs.ok).toBe('false');
      expect(res.outputs['erc-ok']).toBe('false');
      const summaryText = readFileSync(summaryFile, 'utf8');
      expect(summaryText).toContain('ERC / DRC violation details unavailable: spawnSync copperhead ENOENT');
      expect(summaryText).not.toContain('<details>');
      expect(res.stderr).toContain('spawnSync copperhead ENOENT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records child process spawn errors cleanly without leaving incomplete outputs', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-spawn-err-'));
    try {
      writeStubConfig(dir);
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');

      const res = runActionCheck({
        command: path.join(dir, 'nonexistent-copperhead-binary'),
        cwd: dir,
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        tempDir: dir,
      });

      expect(res.exitCode).toBe(1);
      expect(res.parsed).toBeNull();
      expect(res.outputs.ok).toBe('false');
      expect(readFileSync(outputFile, 'utf8')).toContain('ok=false\n');
      expect(readFileSync(summaryFile, 'utf8')).toContain('Copperhead Hardware Check: Error');
      expect(res.stderr.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes as a CLI entrypoint reading INPUT_* environment variables', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-main-'));
    try {
      const repoDir = path.join(dir, 'repo');
      const actionDir = path.join(dir, 'action');
      writeStubConfig(repoDir);
      mkdirSync(path.join(actionDir, 'dist'), { recursive: true });
      writeFileSync(
        path.join(actionDir, 'dist', 'cli.js'),
        `console.log(${JSON.stringify(JSON.stringify(basePassResult))}); process.exit(0);`,
        'utf8',
      );

      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');
      const tempDir = path.join(dir, 'runner-temp');
      mkdirSync(tempDir, { recursive: true });

      const scriptPath = path.join(ROOT, 'scripts', 'github-action-check.mjs');
      const proc = spawnSync(process.execPath, [scriptPath], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...process.env,
          INPUT_REPO_PATH: '.',
          INPUT_COPPERHEAD_VERSION: 'local',
          INPUT_REQUIRE_HARDWARE: 'true',
          INPUT_STEP_SUMMARY: 'true',
          ACTION_PATH: actionDir,
          GITHUB_OUTPUT: outputFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          RUNNER_TEMP: tempDir,
        },
      });

      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain('## Copperhead Hardware Check: Passed');
      expect(proc.stderr).toBe('');
      expect(readFileSync(outputFile, 'utf8')).toContain('ok=true\n');
      expect(readFileSync(summaryFile, 'utf8')).toContain('## Copperhead Hardware Check: Passed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles preflight errors (non-JSON stdout) and respects stepSummary: false', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ch-action-err-'));
    try {
      writeStubConfig(dir);
      const stub = writeStubCli(
        dir,
        `console.error('kicad-cli not found on PATH'); process.exit(1);`,
      );
      const outputFile = path.join(dir, 'gh-output.txt');
      const summaryFile = path.join(dir, 'gh-summary.md');
      writeFileSync(summaryFile, '', 'utf8');

      const res = runActionCheck({
        command: process.execPath,
        prefixArgs: [stub],
        cwd: dir,
        githubOutput: outputFile,
        githubStepSummary: summaryFile,
        stepSummary: 'false',
        tempDir: dir,
      });

      expect(res.exitCode).toBe(1);
      expect(res.parsed).toBeNull();
      expect(res.outputs.ok).toBe('false');
      expect(readFileSync(outputFile, 'utf8')).toContain('ok=false\n');
      expect(readFileSync(summaryFile, 'utf8')).toBe('');
      expect(res.summary).toContain('kicad-cli not found on PATH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
