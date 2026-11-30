import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchToolResult } from '../src/agent/tools.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import type { RunContext } from '../src/agent/context.js';
import { Transcript } from '../src/agent/transcript.js';
import { loadConfig } from '../src/config.js';
import {
  KicadCliTimeoutError, resetKicadCliCache, runDrc, zoneRefillSupported,
} from '../src/kicad/cli.js';
import { execa } from 'execa';

describe('KiCad CLI deadline', () => {
  let repo: string;
  let started: string;
  let survived: string;

  beforeEach(async () => {
    repo = await mkdtemp(path.join(tmpdir(), 'copperhead-kicad-timeout-'));
    started = path.join(repo, 'started');
    survived = path.join(repo, 'survived');
    const fake = path.join(repo, 'fake.cjs');
    await writeFile(fake, [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "if (process.argv[2] === 'version') { console.log('10.0.8'); process.exit(0); }",
      "if (process.env.COPPERHEAD_TEST_KICAD_RECOVERED) { console.log('--refill-zones --save-board'); process.exit(0); }",
      "if (process.env.COPPERHEAD_TEST_KICAD_CHILD) {",
      "  const write = 'setTimeout(() => require(\"node:fs\").writeFileSync(process.argv[1], \"left alive\"), 2200)';",
      "  spawn(process.execPath, ['-e', write, process.env.COPPERHEAD_TEST_KICAD_SURVIVED], { stdio: 'ignore' });",
      "}",
      "writeFileSync(process.env.COPPERHEAD_TEST_KICAD_STARTED, 'started');",
      "setTimeout(() => {}, 12_000);",
    ].join('\n'));
    const isWin = process.platform === 'win32';
    const bin = path.join(repo, isWin ? 'kicad-cli.cmd' : 'kicad-cli');
    const script = isWin
      ? '@echo off\r\n"' + process.execPath + '" "' + fake + '" %*\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + fake + '" "$@"\n';
    await writeFile(bin, script);
    await chmod(bin, 0o755);
    await mkdir(path.join(repo, '.copperhead'));
    await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({
      schematic: 'board.kicad_sch', board: 'board.kicad_pcb',
    }));
    await writeFile(path.join(repo, 'board.kicad_sch'), '(kicad_sch)');
    await writeFile(path.join(repo, 'board.kicad_pcb'), '(kicad_pcb)');
    vi.stubEnv('COPPERHEAD_KICAD_CLI', bin);
    vi.stubEnv('COPPERHEAD_KICAD_TIMEOUT_MS', '800');
    vi.stubEnv('COPPERHEAD_TEST_KICAD_STARTED', started);
    vi.stubEnv('COPPERHEAD_TEST_KICAD_SURVIVED', survived);
    resetKicadCliCache();
  });

  afterEach(async () => {
    resetKicadCliCache();
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  it('kills the stalled process tree and rejects with a typed error', async () => {
    vi.stubEnv('COPPERHEAD_TEST_KICAD_CHILD', '1');
    const result = runDrc(path.join(repo, 'board.kicad_pcb'));
    const error = await result.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(KicadCliTimeoutError);
    expect(error).toMatchObject({ command: 'kicad-cli pcb drc', timeoutMs: 800 });
    expect(await readFile(started, 'utf8')).toBe('started');
    await new Promise((resolve) => setTimeout(resolve, 2300));
    await expect(readFile(survived, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lets the refill capability probe recover after a timeout', async () => {
    await expect(zoneRefillSupported()).rejects.toMatchObject({ command: 'kicad-cli pcb drc --help' });
    vi.stubEnv('COPPERHEAD_TEST_KICAD_RECOVERED', '1');
    await expect(zoneRefillSupported()).resolves.toBe(true);
  });

  it('returns failed agent ERC and DRC reports that keep finish gated', async () => {
    const ledger = new ObligationsLedger();
    ledger.onKicadEdit('board.kicad_sch');
    ledger.onKicadEdit('board.kicad_pcb');
    const transcript = new Transcript(repo);
    await transcript.init();
    const ctx: RunContext = {
      repoRoot: repo, config: await loadConfig(repo), ledger, transcript, runId: 'test-timeout',
      interactive: false, confirm: async () => true, editsUnlocked: true, proposalValidated: true, changeId: null,
      filesTouched: new Set(['board.kicad_sch', 'board.kicad_pcb']), decisions: [], lastErc: null, lastDrc: null,
      lastLegibility: null, lastScore: null, repairCycles: 0, finishRequest: null,
    };
    for (const kind of ['erc', 'drc'] as const) {
      const result = await dispatchToolResult(ctx, 'run_' + kind, {});
      expect(result.ok).toBe(false);
      expect(ledger.openOfKind(kind)).toHaveLength(1);
    }
    expect(ctx.lastErc?.violations[0]?.description).toMatch(/sch erc timed out after 800 ms/);
    expect(ctx.lastDrc?.violations[0]?.description).toMatch(/pcb drc timed out after 800 ms/);
    expect((await dispatchToolResult(ctx, 'finish', { outcome: 'done', summary: 'timeout' })).ok).toBe(false);
  });

  it('exits nonzero with the caught timeout from check', async () => {
    const result = await execa(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', '--repo', repo, 'check',
    ], { reject: false, timeout: 15_000 });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/kicad-cli sch erc timed out after 800 ms/);
  }, 18_000);
});
