import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RunOptions, RunResult } from '../src/agent/loop.js';
import { runCreate } from '../src/commands/create.js';
import { exportNetlist, kicadCliVersion, runErc } from '../src/kicad/cli.js';
import { draftSchematic } from '../src/kicad/draft/draft.js';
import { checkLegibility } from '../src/kicad/legibility.js';
import { parseNetlist } from '../src/kicad/populate.js';
import { readSheetGeometry } from '../src/kicad/sexp.js';
import { symbolSearchDirs } from '../src/kicad/symlib.js';
import { checkDrift } from '../src/memory/drift.js';
import { tempFixtureRepo } from './helpers.js';

const { runAttempt, diagnose } = vi.hoisted(() => ({
  runAttempt: vi.fn<(opts: RunOptions) => Promise<RunResult>>(),
  diagnose: vi.fn(async () => ({ verdict: 'retry', reason: 'replay the same offline draft' })),
}));
vi.mock('../src/agent/loop.js', async (original) => ({
  ...(await original<object>()),
  runAgentLoop: runAttempt,
  makeProvider: async () => ({}),
}));
vi.mock('../src/agent/recovery.js', async (original) => ({
  ...(await original<object>()),
  diagnoseStageFailure: diagnose,
}));
vi.mock('../src/openspec/cli.js', () => ({ openspecInit: async () => ({ ok: true, output: '' }) }));
vi.mock('../src/util/tmp.js', async (original) => ({
  ...(await original<object>()),
  sweepStaleTempDirs: async () => [],
}));

const nets = [
  { name: 'OSC_IN', pins: ['U1.5', 'Y1.1', 'C1.1'] },
  { name: 'OSC_OUT', pins: ['U1.6', 'R1.1'] },
  { name: 'XTAL_DRV', pins: ['R1.2', 'Y1.2', 'C2.1'] },
  { name: 'GND', pins: ['C1.2', 'C2.2', 'U1.23', 'U1.35', 'U1.47', 'U1.8'] },
];
const capFootprint = 'Capacitor_SMD:C_0603_1608Metric';
const parts = [
  { ref: 'U1', libId: 'MCU_ST_STM32F1:STM32F103C8Tx', value: 'STM32F103C8T6', footprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm' },
  { ref: 'Y1', libId: 'Device:Crystal', value: '8MHz', footprint: 'Crystal:Crystal_HC49-U_Vertical' },
  { ref: 'C1', libId: 'Device:C', value: '20p', footprint: capFootprint },
  { ref: 'C2', libId: 'Device:C', value: '20p', footprint: capFootprint },
  { ref: 'R1', libId: 'Device:R', value: '220', footprint: 'Resistor_SMD:R_0603_1608Metric' },
];
const connected = new Set(nets.flatMap(({ pins }) => pins));
const intent = {
  version: 1,
  parts: parts.map((part) => ({ ...part, group: 'Main' })),
  nets,
  // The issue isolates the oscillator. Mark the other MCU pins deliberately unused.
  noConnect: Array.from({ length: 48 }, (_, i) => `U1.${i + 1}`).filter((pin) => !connected.has(pin)),
};

it('drafts the #472 series-resistor oscillator and passes stage 4 on its first attempt', async (ctx) => {
  const symbolDirs = await symbolSearchDirs();
  const hasSymbols = symbolDirs.some((dir) => existsSync(path.join(dir, 'MCU_ST_STM32F1.kicad_sym')));
  const hasKicad = await kicadCliVersion().catch(() => null);
  if (!process.env.CI) ctx.skip(!hasSymbols || !hasKicad, 'requires KiCad and its stock libraries');
  expect(hasSymbols && Boolean(hasKicad), 'requires KiCad and its stock libraries').toBe(true);
  const { repo, cleanup } = await tempFixtureRepo();
  try {
    const schematic = 'oscillator.kicad_sch';
    const schPath = path.join(repo, schematic);
    const intentPath = 'schematic.intent.json';
    const briefPath = path.join(repo, 'brief.md');
    const docs = path.join(repo, 'docs');
    await mkdir(path.join(repo, '.copperhead'), { recursive: true });
    await mkdir(docs, { recursive: true });
    await Promise.all([
      writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ schematic, board: null, maxStageRetries: 1 })),
      writeFile(schPath, '(kicad_sch (version 20231120) (generator eeschema) (lib_symbols))\n'),
      writeFile(briefPath, 'Draft the 8 MHz STM32 oscillator with a series drive resistor.\n'),
      writeFile(path.join(repo, intentPath), JSON.stringify(intent)),
      writeFile(path.join(docs, 'SPEC.md'), '## Budgets\n\nOscillator frequency: 8 MHz.\n'),
      writeFile(path.join(docs, 'SUBSYSTEMS.md'), '## Main\n\nSTM32 crystal oscillator with series damping.\n'),
      writeFile(path.join(docs, 'BOM.md'), [
        '| Refdes | Value | Footprint | MPN | Rationale |',
        '|---|---|---|---|---|',
        ...parts.map(({ ref, value, footprint }) => `| ${ref} | ${value} | ${footprint} | | Oscillator |`),
        '',
      ].join('\n')),
    ]);

    // Replay an identical stage response. Drafting, drift, ERC, legibility, the
    // stage-completion gate and the retry loop all run against real artifacts.
    runAttempt.mockImplementation(async (opts) => {
      expect(opts.meta?.stage?.name).toBe('schematic');
      const draft = await draftSchematic({ repoRoot: repo, schematic, intentPath, docsDir: docs });
      if (!draft.ok) throw new Error(draft.message);
      return {
        outcome: 'success', exitPath: 'done', summary: 'drafted fixture', transcriptDir: '',
        filesTouched: [schematic], commit: null, cacheHits: 0,
        stats: {
          exitPath: 'done', turnsUsed: 0, maxTurns: 40, repairCyclesUsed: 0, maxRepairCycles: 5,
          tokensIn: 0, tokensOut: 0, perTurn: [], durationMs: 0,
        },
      };
    });
    const result = await runCreate({ repoRoot: repo, briefPath, model: 'gpt-5', log: () => {} });
    const legibility = await checkLegibility(schPath, { docsDir: docs });
    const findings = legibility.findings.filter((finding) => finding.severity === 'error');
    const erc = await runErc(schPath);
    const drift = await checkDrift(repo, 'docs', schematic);
    const netlist = parseNetlist(await exportNetlist(schPath));
    const stageCompleted = result.completed.includes('schematic');
    const [sheet] = await readSheetGeometry(schPath);
    const at = (ref: string) => sheet!.symbols.find((symbol) => symbol.ref === ref)!.at;
    const capOffsets = ['C1', 'C2'].map((ref) => ({ x: at(ref).x - at('Y1').x, y: at(ref).y - at('Y1').y }));
    const exportedNets = nets.map(({ name }) => ({
      name,
      pins: (netlist.nets.get(name) ?? netlist.nets.get(`/${name}`))?.map(([ref, pin]) => `${ref}.${pin}`).sort(),
    }));

    // Open codes preserve individual observations. Axial codes group the
    // observations by draft legibility, stage recovery and electrical checks.
    const openCodes = {
      findings,
      attempts: runAttempt.mock.calls.length,
      recoveryDecisions: diagnose.mock.calls.length,
      stageCompleted,
      ercClean: erc.ok,
      driftFindings: drift,
      capOffsets,
      exportedNets,
    };
    const axialCodes = {
      draftLegibility: findings.map((finding) => finding.kind),
      stageRecovery: { retries: Math.max(0, openCodes.attempts - 1), completed: stageCompleted },
      electricalChecks: { ercClean: erc.ok, driftClean: drift.length === 0 },
    };
    console.info(JSON.stringify({ openCodes, axialCodes }));

    expect(exportedNets).toEqual(nets.map(({ name, pins }) => ({ name, pins: [...pins].sort() })));
    expect(erc.ok).toBe(true);
    expect(drift).toEqual([]);
    expect(findings).toEqual([]);
    expect(result.completed).toContain('schematic');
    expect(runAttempt).toHaveBeenCalledTimes(1);
    expect(diagnose).not.toHaveBeenCalled();

    expect(at('C1').y).toBeCloseTo(at('C2').y);
    expect(capOffsets[0]!.x).toBeLessThan(0);
    expect(capOffsets[1]!.x).toBeCloseTo(-capOffsets[0]!.x);
    expect(capOffsets[1]!.y).toBeGreaterThan(0);
    expect(sheet!.labels.find((label) => label.name === 'OSC_OUT')?.y).toBeCloseTo(at('R1').y);
  } finally {
    await cleanup();
  }
}, 60_000);
