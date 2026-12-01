import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchToolResult } from '../src/agent/tools.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import type { RunContext } from '../src/agent/context.js';
import { Transcript } from '../src/agent/transcript.js';
import { loadConfig } from '../src/config.js';
import {
  boardResaveSupported, KicadCliTimeoutError, kicadTimeoutMs, resetKicadCliCache, runDrc, zoneRefillSupported,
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
      "const { copyFileSync, writeFileSync } = require('node:fs');",
      "if (process.argv[2] === 'version') { console.log('10.0.8'); process.exit(0); }",
      "if (process.env.COPPERHEAD_TEST_KICAD_RECOVERED) { console.log('--refill-zones --save-board --force'); process.exit(0); }",
      "const args = process.argv.slice(2);",
      "const refilledBoard = process.env.COPPERHEAD_TEST_KICAD_REFILLED;",
      "if (refilledBoard && args.includes('--help')) {",
      "  console.log(args[1] === 'drc' ? '--refill-zones --save-board' : '--force'); process.exit(0);",
      "}",
      "if (refilledBoard && args[1] === 'drc') {",
      "  if (args.includes('--refill-zones')) copyFileSync(refilledBoard, args.at(-1));",
      "  writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify({ violations: [] }));",
      "  process.exit(0);",
      "}",
      "if (process.env.COPPERHEAD_TEST_KICAD_CHILD) {",
      "  const write = 'setTimeout(() => require(\"node:fs\").writeFileSync(process.argv[1], \"left alive\"), 2200)';",
      "  spawn(process.execPath, ['-e', write, process.env.COPPERHEAD_TEST_KICAD_SURVIVED], { stdio: 'ignore' });",
      "}",
      "writeFileSync(process.env.COPPERHEAD_TEST_KICAD_STARTED, String(process.pid));",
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
    expect(Number(await readFile(started, 'utf8'))).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 2300));
    await expect(readFile(survived, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('kills the detached KiCad group when Copperhead receives SIGINT', async () => {
    vi.stubEnv('COPPERHEAD_KICAD_TIMEOUT_MS', '15000');
    vi.stubEnv('COPPERHEAD_TEST_KICAD_CHILD', '1');
    const copperhead = execa(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', '--repo', repo, 'check',
    ], { reject: false });
    let kicadPid: number | undefined;
    try {
      await vi.waitFor(async () => {
        kicadPid = Number(await readFile(started, 'utf8'));
        expect(kicadPid).toBeGreaterThan(0);
      }, { timeout: 7_000, interval: 25 });
      copperhead.kill('SIGINT');
      expect((await copperhead).signal).toBe('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 2_300));
      await expect(readFile(survived, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (copperhead.exitCode === null && copperhead.signalCode === null) copperhead.kill('SIGKILL');
      await copperhead;
      // Ensure the deliberate regression run cannot leave its fake KiCad behind.
      if (kicadPid !== undefined && kicadPid > 0) {
        try { process.kill(-kicadPid, 'SIGKILL'); } catch { /* the group has exited */ }
      }
    }
  }, 12_000);

  it('lets the refill capability probe recover after a timeout', async () => {
    await expect(zoneRefillSupported()).rejects.toMatchObject({ command: 'kicad-cli pcb drc --help' });
    vi.stubEnv('COPPERHEAD_TEST_KICAD_RECOVERED', '1');
    await expect(zoneRefillSupported()).resolves.toBe(true);
  });

  it('lets the board resave capability probe recover after a timeout', async () => {
    await expect(boardResaveSupported()).rejects.toMatchObject({ command: 'kicad-cli pcb upgrade --help' });
    vi.stubEnv('COPPERHEAD_TEST_KICAD_RECOVERED', '1');
    await expect(boardResaveSupported()).resolves.toBe(true);
  });

  it.each(['180s', '0'])('rejects an invalid timeout override (%s)', (override) => {
    vi.stubEnv('COPPERHEAD_KICAD_TIMEOUT_MS', override);
    expect(() => kicadTimeoutMs(['version'])).toThrow(/must be an integer/);
  });

  it('uses the default deadline for each command class', () => {
    vi.stubEnv('COPPERHEAD_KICAD_TIMEOUT_MS', undefined);
    expect(kicadTimeoutMs(['version'])).toBe(30_000);
    expect(kicadTimeoutMs(['pcb', 'export', 'step', '--help'])).toBe(30_000);
    expect(kicadTimeoutMs(['pcb', 'drc'])).toBe(180_000);
    expect(kicadTimeoutMs(['pcb', 'drc', '--refill-zones'])).toBe(300_000);
    expect(kicadTimeoutMs(['pcb', 'export', 'step'])).toBe(600_000);
  });

  async function editedContext(): Promise<RunContext> {
    const ledger = new ObligationsLedger();
    ledger.onKicadEdit('board.kicad_sch');
    ledger.onKicadEdit('board.kicad_pcb');
    const transcript = new Transcript(repo);
    await transcript.init();
    return {
      repoRoot: repo, config: await loadConfig(repo), ledger, transcript, runId: 'test-timeout',
      interactive: false, confirm: async () => true, editsUnlocked: true, proposalValidated: true, changeId: null,
      filesTouched: new Set(['board.kicad_sch', 'board.kicad_pcb']), decisions: [], lastErc: null, lastDrc: null,
      lastLegibility: null, lastScore: null, repairCycles: 0, finishRequest: null,
    };
  }

  it('returns failed agent ERC and DRC reports that keep finish gated', async () => {
    const ctx = await editedContext();
    for (const kind of ['erc', 'drc'] as const) {
      const result = await dispatchToolResult(ctx, 'run_' + kind, {});
      expect(result.ok).toBe(false);
      expect(ctx.ledger.openOfKind(kind)).toHaveLength(1);
    }
    expect(ctx.lastErc?.violations[0]?.description).toMatch(/sch erc timed out after 800 ms/);
    expect(ctx.lastDrc?.violations[0]?.description).toMatch(/pcb drc timed out after 800 ms/);
    expect((await dispatchToolResult(ctx, 'finish', { outcome: 'done', summary: 'timeout' })).ok).toBe(false);
  });

  it('restores the original schematic when the edit load probe times out', async () => {
    const ctx = await editedContext();
    const schematic = 'board.kicad_sch';
    const target = path.join(repo, schematic);
    const original = await readFile(target, 'utf8');
    const result = await dispatchToolResult(ctx, 'edit_file', {
      path: schematic, old_string: original, new_string: '(kicad_sch (version 20250114))',
    });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/sch export netlist timed out after 800 ms/);
    expect(await readFile(target, 'utf8')).toBe(original);
  });

  it('keeps DRC gated when the refill resave times out and stored-fill DRC passes', async () => {
    const original = await readFile(new URL('./fixtures/zones/unfilled.kicad_pcb', import.meta.url), 'utf8');
    const board = path.join(repo, 'board.kicad_pcb');
    await writeFile(board, original);
    vi.stubEnv('COPPERHEAD_TEST_KICAD_REFILLED', fileURLToPath(new URL('./fixtures/zones/fresh.kicad_pcb', import.meta.url)));
    expect((await runDrc(board)).ok).toBe(true);

    const ctx = await editedContext();
    const result = await dispatchToolResult(ctx, 'run_drc', {});
    expect(Number(await readFile(started, 'utf8'))).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    expect(ctx.lastDrc?.violations).toMatchObject([{
      type: 'kicad_timeout', description: expect.stringContaining('pcb upgrade timed out after 800 ms'),
    }]);
    expect(ctx.ledger.openOfKind('drc')).toHaveLength(1);
    expect(await readFile(board, 'utf8')).toBe(original);
  });

  it('exits nonzero with the caught timeout from check', async () => {
    const result = await execa(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', '--repo', repo, 'check',
    ], { reject: false, timeout: 15_000 });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/kicad-cli sch erc timed out after 800 ms/);
  }, 18_000);
});
