import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import type { RunOptions, RunResult } from '../src/agent/loop.js';
import type { Provider } from '../src/agent/types.js';
import { CachingProvider } from '../src/agent/response-cache.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const USB_C_BRIEF = path.join(ROOT, 'examples', 'simple', 'usb-c-breakout.md');

/**
 * End-to-end coverage for the 8-stage `copperhead create` pipeline (#66):
 * - Drives all 8 stages (`spec-seed` -> `architecture` -> `part-selection` ->
 *   `schematic` -> `layout-draft` -> `outputs` -> `firmware` -> `devplan`)
 *   against `examples/simple/usb-c-breakout.md` and verifies exit/completion,
 *   provenance (`BRIEF.sha256`), JLCPCB BOM emission, `# No firmware` waiver,
 *   and `.copperhead/runs/REPORT.md` + `report.json`.
 * - Verifies `CachingProvider` deterministic replay from `.copperhead/llm-cache/`.
 * - Fails loudly when a stage wedges, when ERC false-greens on a zero-symbol
 *   schematic, or when the final stage is not reached.
 */

const state = vi.hoisted(() => ({
  schematicHasSymbols: true,
  ercOk: true,
  drcOk: true,
  legibilityErrors: 0,
  driftCount: 0,
  boardMatches: true,
  stageHandler: null as null | ((opts: RunOptions) => Promise<void>),
}));

const mockRunAgentLoop = vi.hoisted(() => vi.fn<(opts: RunOptions) => Promise<RunResult>>());
const mockDiagnose = vi.hoisted(() => vi.fn());

vi.mock('../src/agent/loop.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  makeProvider: async () => ({ name: 'mock', close: async () => {} }),
  runAgentLoop: mockRunAgentLoop,
}));

vi.mock('../src/agent/recovery.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  diagnoseStageFailure: mockDiagnose,
  transcriptExcerpt: async () => '',
  symbolAvailabilityFacts: async () => '',
}));

vi.mock('../src/openspec/cli.js', () => ({
  openspecInit: async () => ({ ok: true, output: 'mocked' }),
}));

vi.mock('../src/commands/check.js', () => ({
  runCheck: async () => ({ ok: true }),
}));

vi.mock('../src/kicad/cli.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runErc: async () => ({
    ok: state.ercOk,
    tool: 'erc',
    source: 'mock',
    violations: state.ercOk ? [] : [{ type: 'pin_not_connected', severity: 'error', description: 'unconnected pin' }],
    unconnected: 0,
    errors: state.ercOk ? 0 : 1,
    warnings: 0,
  }),
  runDrc: async () => ({
    ok: state.drcOk,
    tool: 'drc',
    source: 'mock',
    violations: state.drcOk ? [] : [{ type: 'clearance', severity: 'error', description: 'clearance violation' }],
    unconnected: 0,
    errors: state.drcOk ? 0 : 1,
    warnings: 0,
  }),
  exportNetlist: async () => '(export (version "E") (components) (nets))',
  exportSvg: async () => [],
}));

vi.mock('../src/kicad/sexp.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listSymbols: async () =>
    state.schematicHasSymbols
      ? [
          { ref: 'J1', value: 'USB_C_Receptacle_USB2.0_16P', libId: 'Connector:USB_C_Receptacle_USB2.0_16P' },
          { ref: 'R1', value: '5.1k', libId: 'Device:R' },
          { ref: 'R2', value: '5.1k', libId: 'Device:R' },
          { ref: 'F1', value: '3A', libId: 'Device:Polyfuse' },
          { ref: 'D1', value: 'GREEN', libId: 'Device:LED' },
          { ref: 'R3', value: '1k', libId: 'Device:R' },
        ]
      : [],
}));

vi.mock('../src/memory/drift.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkDrift: async () => (state.driftCount === 0 ? [] : [{ kind: 'missing-in-schematic', ref: 'R1' }]),
}));

vi.mock('../src/kicad/legibility.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkLegibility: async () => ({
    ok: state.legibilityErrors === 0,
    findings: [],
    counts: { error: state.legibilityErrors, warning: 0, info: 0 },
  }),
}));

vi.mock('../src/kicad/footprints.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/kicad/footprints.js')>();
  return {
    ...actual,
    FootprintResolver: {
      create: async () => ({ searched: [] }),
    },
    missingFootprints: async () => [],
  };
});

vi.mock('../src/kicad/parts/stage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/kicad/parts/stage.js')>();
  return {
    ...actual,
    checkPartsManifest: async (repoRoot: string, config: { docs: string }) => {
      const manifestRel = path.join(config.docs, 'parts.intent.json');
      const manifestAbs = path.join(repoRoot, manifestRel);
      if (!existsSync(manifestAbs)) {
        return {
          manifestPath: manifestRel,
          manifest: null,
          shapeFindings: [{ detail: 'missing docs/parts.intent.json' }],
          validation: null,
          rendered: null,
          bomMatches: false,
        };
      }
      const parsed = JSON.parse(await readFile(manifestAbs, 'utf8'));
      const bomAbs = path.join(repoRoot, config.docs, 'BOM.md');
      const bomText = existsSync(bomAbs) ? await readFile(bomAbs, 'utf8') : null;
      return {
        manifestPath: manifestRel,
        manifest: parsed,
        shapeFindings: [],
        validation: {
          ok: true,
          findings: [],
          missingLibraries: [],
          entries: [],
        },
        rendered: bomText,
        bomMatches: bomText !== null,
      };
    },
  };
});

vi.mock('../src/kicad/populate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/kicad/populate.js')>();
  return {
    ...actual,
    populateBoard: async () => ({
      unchanged: false,
      placed: ['J1', 'R1', 'R2', 'F1', 'D1', 'R3'],
      nets: 4,
      outline: { width: 30, height: 20, grown: false },
    }),
    boardFootprints: () => [],
    boardMatchesNetlist: () => ({
      ok: state.boardMatches,
      missing: state.boardMatches ? [] : ['J1'],
      extra: [],
      changed: [],
    }),
    padNetMismatches: () => [],
    parseNetlist: () => ({ parts: [], nets: [] }),
  };
});

import { runCreate, STAGES } from '../src/commands/create.js';

function okResult(): RunResult {
  return {
    outcome: 'success',
    exitPath: 'done',
    summary: 'stage completed',
    transcriptDir: '',
    filesTouched: [],
    commit: null,
    stats: {
      exitPath: 'done',
      turnsUsed: 2,
      maxTurns: 40,
      repairCyclesUsed: 0,
      maxRepairCycles: 5,
      tokensIn: 500,
      tokensOut: 150,
      perTurn: [],
      durationMs: 250,
    },
    cacheHits: 0,
  };
}

async function createTempGitRepo(): Promise<{ repo: string; cleanup: () => Promise<void> }> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-'));
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await writeFile(path.join(repo, '.gitignore'), '.env\n.copperhead/runs/\n.copperhead/llm-cache/\n', 'utf8');
  await writeFile(path.join(repo, 'README.md'), '# USB-C Power Breakout\n', 'utf8');
  await execa('git', ['init', '-q'], { cwd: repo });
  await execa('git', ['config', 'user.email', 'e2e@copperhead.local'], { cwd: repo });
  await execa('git', ['config', 'user.name', 'copperhead-e2e'], { cwd: repo });
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  return { repo, cleanup: () => rm(repo, { recursive: true, force: true }) };
}

async function fulfillStageArtifacts(repoRoot: string, stageRequest: string): Promise<void> {
  const docs = path.join(repoRoot, 'docs');
  await mkdir(docs, { recursive: true });

  if (stageRequest.includes('spec-seed')) {
    await writeFile(
      path.join(docs, 'SPEC.md'),
      '# USB-C Power Breakout Spec\n\n## Budgets\n\n- Output current: 3A continuous\n- Quiescent current: < 2mA\n- Board area: 30mm x 20mm\n',
      'utf8',
    );
  } else if (stageRequest.includes('architecture')) {
    await writeFile(
      path.join(docs, 'SUBSYSTEMS.md'),
      '# Subsystems\n\n## Power Input & CC Termination\n\nUSB-C receptacle with 5.1k Rd resistors on CC1 and CC2.\n\n## Output Protection & Indicator\n\n3A polyfuse and 1k-limited green power LED.\n',
      'utf8',
    );
  } else if (stageRequest.includes('part-selection')) {
    await writeFile(
      path.join(docs, 'parts.intent.json'),
      JSON.stringify(
        {
          version: 1,
          parts: [
            {
              ref: 'J1',
              value: 'USB_C_Receptacle',
              group: 'Power Input & CC Termination',
              libId: 'Connector:USB_C_Receptacle_USB2.0_16P',
              footprint: 'Connector_USB:USB_C_Receptacle_GCT_USB4105',
              mpn: 'USB4105-GF-A',
              rationale: '5V 3A sink receptacle',
              verified: true,
            },
            {
              ref: 'R1',
              value: '5.1k',
              group: 'Power Input & CC Termination',
              package: '0603',
              mpn: 'RC0603FR-075K1L',
              rationale: 'CC1 Rd pull-down',
              verified: true,
            },
            {
              ref: 'R2',
              value: '5.1k',
              group: 'Power Input & CC Termination',
              package: '0603',
              mpn: 'RC0603FR-075K1L',
              rationale: 'CC2 Rd pull-down',
              verified: true,
            },
            {
              ref: 'F1',
              value: '3A',
              group: 'Output Protection & Indicator',
              libId: 'Device:Polyfuse',
              footprint: 'Fuse:Fuse_1812_4532Metric',
              mpn: 'MF-MSMF300/24X-2',
              rationale: 'Output short protection',
              verified: true,
            },
            {
              ref: 'D1',
              value: 'GREEN',
              group: 'Output Protection & Indicator',
              package: '0603',
              mpn: 'LTST-C191KGKT',
              rationale: 'Power indicator',
              verified: true,
            },
            {
              ref: 'R3',
              value: '1k',
              group: 'Output Protection & Indicator',
              package: '0603',
              mpn: 'RC0603FR-071KL',
              rationale: 'LED current limit',
              verified: true,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      path.join(docs, 'BOM.md'),
      [
        '# Bill of Materials',
        '',
        '| Refdes | Value | Footprint | MPN | Rationale |',
        '|---|---|---|---|---|',
        '| J1 | USB_C_Receptacle | Connector_USB:USB_C_Receptacle_GCT_USB4105 | USB4105-GF-A | 5V 3A sink receptacle |',
        '| R1 | 5.1k | Resistor_SMD:R_0603_1608Metric | RC0603FR-075K1L | CC1 Rd pull-down |',
        '| R2 | 5.1k | Resistor_SMD:R_0603_1608Metric | RC0603FR-075K1L | CC2 Rd pull-down |',
        '| F1 | 3A | Fuse:Fuse_1812_4532Metric | MF-MSMF300/24X-2 | Output short protection |',
        '| D1 | GREEN | LED_SMD:LED_0603_1608Metric | LTST-C191KGKT | Power indicator |',
        '| R3 | 1k | Resistor_SMD:R_0603_1608Metric | RC0603FR-071KL | LED current limit |',
        '',
      ].join('\n'),
      'utf8',
    );
  } else if (stageRequest.includes('schematic')) {
    const cfg = JSON.parse(await readFile(path.join(repoRoot, '.copperhead', 'config.json'), 'utf8')) as {
      schematic?: string;
    };
    const schPath = path.join(repoRoot, cfg.schematic ?? 'hardware/board.kicad_sch');
    await mkdir(path.dirname(schPath), { recursive: true });
    await writeFile(schPath, '(kicad_sch (version 20231120) (generator "copperhead-e2e"))\n', 'utf8');
    state.schematicHasSymbols = true;
  } else if (stageRequest.includes('layout-draft')) {
    await writeFile(
      path.join(docs, 'LAYOUT.md'),
      '# Layout\n\n## Draft quality\n\nAll 6 footprints placed inside 30mm x 20mm outline; 0 unrouted connections.\n',
      'utf8',
    );
  } else if (stageRequest.includes('outputs')) {
    const outDir = path.join(repoRoot, 'outputs');
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, 'board-F_Cu.gbr'), 'G04 copperhead e2e gerber*\nM02*\n', 'utf8');
    await writeFile(path.join(outDir, 'BOM.csv'), 'Refdes,Value,MPN\nR1,5.1k,RC0603FR-075K1L\n', 'utf8');
  } else if (stageRequest.includes('firmware')) {
    const fwDir = path.join(repoRoot, 'firmware');
    await mkdir(fwDir, { recursive: true });
    await writeFile(
      path.join(fwDir, 'README.md'),
      '# No firmware\n\nThis USB-C 5V power breakout contains only passive and non-programmable components per SPEC.md and SUBSYSTEMS.md.\n',
      'utf8',
    );
  } else if (stageRequest.includes('devplan')) {
    await writeFile(
      path.join(docs, 'DEVPLAN.md'),
      '# Bring-up & Verification Plan\n\n## Bring-up Steps\n\n1. Inspect solder joints on J1, R1, R2.\n2. Measure VBUS to GND resistance before plugging in.\n3. Connect 5V USB-C charger and verify 5.0V on screw terminal.\n',
      'utf8',
    );
  }
}

beforeEach(() => {
  state.schematicHasSymbols = false;
  state.ercOk = true;
  state.drcOk = true;
  state.legibilityErrors = 0;
  state.driftCount = 0;
  state.boardMatches = true;
  state.stageHandler = null;
  mockRunAgentLoop.mockReset();
  mockDiagnose.mockReset();
  mockDiagnose.mockResolvedValue({ verdict: 'abort', reason: 'e2e stop' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('copperhead create 8-stage E2E pipeline (#66)', () => {
  it('completes all 8 stages on examples/simple/usb-c-breakout.md, writes provenance, JLCPCB BOM, and run report', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    const logs: string[] = [];
    const seenStages: string[] = [];

    try {
      mockRunAgentLoop.mockImplementation(async (opts) => {
        seenStages.push(opts.request);
        await fulfillStageArtifacts(opts.repoRoot, opts.request);
        if (opts.stageGate) {
          const gap = await opts.stageGate();
          expect(gap).toBeNull();
        }
        return okResult();
      });

      const res = await runCreate({
        repoRoot: repo,
        briefPath: USB_C_BRIEF,
        model: 'gpt-5',
        log: (line) => logs.push(line),
      });

      expect(res.ok).toBe(true);
      expect(res.completed).toEqual(STAGES.map((s) => s.name));
      expect(seenStages).toEqual(STAGES.map((s) => `create pipeline stage: ${s.name}`));

      // Brief provenance recorded
      const briefShaFile = path.join(repo, 'docs', 'BRIEF.sha256');
      expect(existsSync(briefShaFile)).toBe(true);
      const expectedSha = createHash('sha256').update(await readFile(USB_C_BRIEF, 'utf8')).digest('hex');
      expect(await readFile(briefShaFile, 'utf8')).toContain(`sha256: ${expectedSha}`);

      // JLCPCB assembly BOM emitted deterministically after outputs with grouped R1,R2 row
      const jlcpcbBomPath = path.join(repo, 'outputs', 'jlcpcb-bom.csv');
      expect(existsSync(jlcpcbBomPath)).toBe(true);
      const jlcpcbBom = await readFile(jlcpcbBomPath, 'utf8');
      const bomLines = jlcpcbBom.trim().split(/\r?\n/);
      expect(bomLines[0]).toBe('Comment,Designator,Footprint,LCSC Part #');
      expect(bomLines).toContain('5.1k,"R1,R2",Resistor_SMD:R_0603_1608Metric,');
      expect(bomLines).toContain('USB_C_Receptacle,J1,Connector_USB:USB_C_Receptacle_GCT_USB4105,');
      expect(bomLines).toContain('3A,F1,Fuse:Fuse_1812_4532Metric,');
      expect(bomLines).toContain('GREEN,D1,LED_SMD:LED_0603_1608Metric,');
      expect(bomLines).toContain('1k,R3,Resistor_SMD:R_0603_1608Metric,');

      // End-of-run report records all 8 stages
      const reportJson = JSON.parse(
        await readFile(path.join(repo, '.copperhead', 'runs', 'report.json'), 'utf8'),
      ) as { stageCount: number; ran: number; resumed: number; stages: Array<{ name: string }> };
      expect(reportJson.stageCount).toBe(8);
      expect(reportJson.ran).toBe(8);
      expect(reportJson.resumed).toBe(0);
      expect(reportJson.stages.map((s) => s.name)).toEqual(STAGES.map((s) => s.name));
      expect(existsSync(path.join(repo, '.copperhead', 'runs', 'REPORT.md'))).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('replays cached LLM turns deterministically via CachingProvider without calling the inner provider', async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-cache-'));
    try {
      let innerCalls = 0;
      const inner: Provider = {
        name: 'openai',
        chat: async () => {
          innerCalls++;
          return {
            text: 'cached turn response',
            toolCalls: [],
            usage: { inputTokens: 120, outputTokens: 45 },
          };
        },
      };

      const messages = [{ role: 'user' as const, content: 'stage 1: spec-seed' }];
      const tools = [{ name: 'write_file', description: 'write', parameters: {} }];

      const writer = new CachingProvider(inner, cacheDir, undefined, 'gpt-5');
      const first = await writer.chat(messages, tools);
      expect(innerCalls).toBe(1);
      expect(first.usage).toEqual({ inputTokens: 120, outputTokens: 45 });

      const replayLogs: string[] = [];
      const replayer = new CachingProvider(inner, cacheDir, (s) => replayLogs.push(s), 'gpt-5');
      const second = await replayer.chat(messages, tools);
      expect(innerCalls).toBe(1);
      expect(second.text).toBe('cached turn response');
      expect(second.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
      expect(replayer.cacheHits).toBe(1);
      expect(replayLogs[0]).toContain('replayed a cached response');
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('fails loudly when ERC false-greens on a zero-symbol schematic', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    try {
      state.schematicHasSymbols = false;
      state.ercOk = true; // simulated false-green ERC on an empty sheet
      state.driftCount = 0;
      state.legibilityErrors = 0;

      mockRunAgentLoop.mockImplementation(async (opts) => {
        await fulfillStageArtifacts(opts.repoRoot, opts.request);
        // Simulate an agent that leaves the schematic empty despite ERC reporting clean
        if (opts.request.includes('schematic')) state.schematicHasSymbols = false;
        return okResult();
      });

      const res = await runCreate({
        repoRoot: repo,
        briefPath: USB_C_BRIEF,
        model: 'gpt-5',
        log: () => {},
      });

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual(['spec-seed', 'architecture', 'part-selection']);
      expect(res.completed).not.toContain('schematic');
      expect(res.completed).not.toContain('devplan');
    } finally {
      await cleanup();
    }
  });

  it('fails loudly when a stage wedges with outcome=success but unmet contract', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    try {
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('spec-seed')) {
          const docs = path.join(opts.repoRoot, 'docs');
          await mkdir(docs, { recursive: true });
          // Placeholder-only Budgets section must NOT satisfy spec-seed
          await writeFile(path.join(docs, 'SPEC.md'), '# Spec\n\n## Budgets\n\n<!-- TODO -->\n', 'utf8');
          return okResult();
        }
        await fulfillStageArtifacts(opts.repoRoot, opts.request);
        return okResult();
      });

      const res = await runCreate({
        repoRoot: repo,
        briefPath: USB_C_BRIEF,
        model: 'gpt-5',
        log: () => {},
      });

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('fails loudly when outputs stage creates an empty outputs directory and never reaches devplan', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    try {
      mockRunAgentLoop.mockImplementation(async (opts) => {
        if (opts.request.includes('outputs')) {
          await mkdir(path.join(opts.repoRoot, 'outputs'), { recursive: true });
          return okResult();
        }
        await fulfillStageArtifacts(opts.repoRoot, opts.request);
        return okResult();
      });

      const res = await runCreate({
        repoRoot: repo,
        briefPath: USB_C_BRIEF,
        model: 'gpt-5',
        log: () => {},
      });

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual(['spec-seed', 'architecture', 'part-selection', 'schematic', 'layout-draft']);
      expect(res.completed).not.toContain('outputs');
      expect(res.completed).not.toContain('devplan');
    } finally {
      await cleanup();
    }
  });
});
