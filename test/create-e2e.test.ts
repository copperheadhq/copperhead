import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import type { ChatMessage, Provider, ProviderResponse, ToolCall } from '../src/agent/types.js';
import { CachingProvider } from '../src/agent/response-cache.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const USB_C_BRIEF = path.join(ROOT, 'examples', 'simple', 'usb-c-breakout.md');

/**
 * Offline end-to-end orchestration & loop coverage for the 8-stage `copperhead create` pipeline (#66):
 * - Drives the real `runAgentLoop` with a scripted `Provider` through all 8 stages
 *   (`spec-seed` -> `architecture` -> `part-selection` -> `schematic` ->
 *   `layout-draft` -> `outputs` -> `firmware` -> `devplan`) against
 *   `examples/simple/usb-c-breakout.md`, verifying real `finish` gates, 8 git
 *   stage commits, provenance (`BRIEF.sha256`), JLCPCB BOM emission,
 *   `# No firmware` waiver, and `.copperhead/runs/REPORT.md` + `report.json`.
 * - Verifies `CachingProvider` deterministic replay from `.copperhead/llm-cache/`.
 * - Fails loudly when a stage wedges, when ERC false-greens on a zero-symbol
 *   schematic, or when the final stage is not reached, with `isComplete` guard checks.
 */

const state = vi.hoisted(() => ({
  schematicHasSymbols: true,
  ercOk: true,
  drcOk: true,
  legibilityErrors: 0,
  driftCount: 0,
  boardMatches: true,
  stageToolOverride: null as null | ((stage: string) => ToolCall[] | null),
}));

const mockMakeProvider = vi.hoisted(() => vi.fn<() => Provider>());
const mockDiagnose = vi.hoisted(() => vi.fn());

vi.mock('../src/agent/providers/openai.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agent/providers/openai.js')>();
  return {
    ...actual,
    OpenAIProvider: class MockOpenAIProvider implements Provider {
      name = 'openai';
      private readonly inner: Provider;
      constructor() {
        this.inner = mockMakeProvider();
      }
      chat(messages: ChatMessage[], tools: Parameters<Provider['chat']>[1], signal?: AbortSignal) {
        return this.inner.chat(messages, tools, signal);
      }
    },
  };
});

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

const PARTS_INTENT_JSON = JSON.stringify(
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
);

const BOM_MD = [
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
].join('\n');

async function createTempGitRepo(): Promise<{ repo: string; cleanup: () => Promise<void> }> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-'));
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await mkdir(path.join(repo, 'hardware'), { recursive: true });
  await writeFile(path.join(repo, '.gitignore'), '.env\n.copperhead/runs/\n.copperhead/llm-cache/\n', 'utf8');
  await writeFile(path.join(repo, 'README.md'), '# USB-C Power Breakout\n', 'utf8');
  await writeFile(
    path.join(repo, 'hardware', 'board.kicad_sch'),
    '(kicad_sch (version 20231120) (generator "copperhead-e2e"))\n',
    'utf8',
  );
  await writeFile(
    path.join(repo, 'hardware', 'board.kicad_pcb'),
    '(kicad_pcb (version 20231014) (generator "copperhead-e2e"))\n',
    'utf8',
  );
  await writeFile(
    path.join(repo, '.copperhead', 'config.json'),
    JSON.stringify({ docs: 'docs', schematic: 'hardware/board.kicad_sch', board: 'hardware/board.kicad_pcb' }, null, 2),
    'utf8',
  );
  await execa('git', ['init', '-q'], { cwd: repo });
  await execa('git', ['config', 'user.email', 'e2e@copperhead.local'], { cwd: repo });
  await execa('git', ['config', 'user.name', 'copperhead-e2e'], { cwd: repo });
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  return { repo, cleanup: () => rm(repo, { recursive: true, force: true }) };
}

function detectStage(messages: ChatMessage[]): string {
  const userText = messages
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
  for (const s of STAGES) {
    if (userText.includes(`Request: create pipeline stage: ${s.name}`)) return s.name;
  }
  return 'unknown';
}

function defaultStageEdits(stage: string): ToolCall[] {
  switch (stage) {
    case 'spec-seed':
      return [
        {
          id: 'w1',
          name: 'write_file',
          args: {
            path: 'docs/SPEC.md',
            content:
              '# USB-C Power Breakout Spec\n\n## Budgets\n\n- Output current: 3A continuous\n- Quiescent current: < 2mA\n- Board area: 30mm x 20mm\n',
          },
        },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    case 'architecture':
      return [
        {
          id: 'w1',
          name: 'write_file',
          args: {
            path: 'docs/SUBSYSTEMS.md',
            content:
              '# Subsystems\n\n## Power Input & CC Termination\n\nUSB-C receptacle with 5.1k Rd resistors on CC1 and CC2.\n\n## Output Protection & Indicator\n\n3A polyfuse and 1k-limited green power LED.\n',
          },
        },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    case 'part-selection':
      return [
        { id: 'w1', name: 'write_file', args: { path: 'docs/parts.intent.json', content: PARTS_INTENT_JSON } },
        { id: 'w2', name: 'write_file', args: { path: 'docs/BOM.md', content: BOM_MD } },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    case 'schematic':
      state.schematicHasSymbols = true;
      return [
        {
          id: 'e1',
          name: 'edit_file',
          args: {
            path: 'hardware/board.kicad_sch',
            old_string: '(generator "copperhead-e2e")',
            new_string: '(generator "copperhead-e2e")\n  (symbol (lib_id "Device:R"))',
          },
        },
        { id: 'erc1', name: 'run_erc', args: {} },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    case 'layout-draft':
      return [
        {
          id: 'w1',
          name: 'write_file',
          args: {
            path: 'docs/LAYOUT.md',
            content:
              '# Layout\n\n## Draft quality\n\nAll 6 footprints placed inside 30mm x 20mm outline; 0 unrouted connections.\n',
          },
        },
        { id: 'drc1', name: 'run_drc', args: {} },
        { id: 'erc1', name: 'run_erc', args: {} },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    case 'outputs':
      return [
        { id: 'w1', name: 'write_file', args: { path: 'outputs/board-F_Cu.gbr', content: 'G04 copperhead e2e gerber*\nM02*\n' } },
        { id: 'w2', name: 'write_file', args: { path: 'outputs/BOM.csv', content: 'Refdes,Value,MPN\nR1,5.1k,RC0603FR-075K1L\n' } },
      ];
    case 'firmware':
      return [
        {
          id: 'w1',
          name: 'write_file',
          args: {
            path: 'firmware/README.md',
            content:
              '# No firmware\n\nThis USB-C 5V power breakout contains only passive and non-programmable components per SPEC.md and SUBSYSTEMS.md.\n',
          },
        },
        { id: 'erc1', name: 'run_erc', args: {} },
        { id: 'drc1', name: 'run_drc', args: {} },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    case 'devplan':
      return [
        {
          id: 'w1',
          name: 'write_file',
          args: {
            path: 'docs/DEVPLAN.md',
            content:
              '# Bring-up & Verification Plan\n\n## Bring-up Steps\n\n1. Inspect solder joints on J1, R1, R2.\n2. Measure VBUS to GND resistance before plugging in.\n3. Connect 5V USB-C charger and verify 5.0V on screw terminal.\n',
          },
        },
        { id: 'erc1', name: 'run_erc', args: {} },
        { id: 'drc1', name: 'run_drc', args: {} },
        { id: 'd1', name: 'check_drift', args: {} },
      ];
    default:
      return [];
  }
}

function makeScriptedProvider(seenStages: string[]): Provider {
  let turn = 0;
  let stageName = 'unknown';

  return {
    name: 'scripted-e2e',
    chat: async (messages: ChatMessage[]): Promise<ProviderResponse> => {
      turn++;
      if (turn === 1) {
        stageName = detectStage(messages);
        seenStages.push(`create pipeline stage: ${stageName}`);
        return {
          text: `Proposing change for ${stageName}`,
          toolCalls: [
            {
              id: 'p1',
              name: 'propose_change',
              args: {
                id: `e2e-${stageName}`,
                why: `Execute ${stageName} stage`,
                what_changes: `- Complete ${stageName}`,
                tasks: `- [x] ${stageName}`,
              },
            },
            { id: 'v1', name: 'validate_change', args: {} },
          ],
          usage: { inputTokens: 100, outputTokens: 40 },
        };
      }
      if (turn === 2) {
        const overridden = state.stageToolOverride?.(stageName);
        const toolCalls = overridden ?? defaultStageEdits(stageName);
        return {
          text: `Applying artifacts for ${stageName}`,
          toolCalls,
          usage: { inputTokens: 120, outputTokens: 50 },
        };
      }
      return {
        text: `Finishing ${stageName}`,
        toolCalls: [
          {
            id: 'f1',
            name: 'finish',
            args: { outcome: 'done', summary: `${stageName} complete` },
          },
        ],
        usage: { inputTokens: 80, outputTokens: 20 },
      };
    },
  };
}

beforeEach(() => {
  state.schematicHasSymbols = false;
  state.ercOk = true;
  state.drcOk = true;
  state.legibilityErrors = 0;
  state.driftCount = 0;
  state.boardMatches = true;
  state.stageToolOverride = null;
  mockMakeProvider.mockReset();
  mockDiagnose.mockReset();
  mockDiagnose.mockResolvedValue({ verdict: 'abort', reason: 'e2e stop' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('copperhead create 8-stage E2E orchestration (#66)', () => {
  it('completes all 8 stages via real runAgentLoop, writes provenance, JLCPCB BOM, 8 stage commits, and run report', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    const logs: string[] = [];
    const seenStages: string[] = [];

    try {
      mockMakeProvider.mockImplementation(() => makeScriptedProvider(seenStages));

      const res = await runCreate({
        repoRoot: repo,
        briefPath: USB_C_BRIEF,
        model: 'gpt-5',
        log: (line) => logs.push(line),
      });

      expect(res.ok, logs.slice(-45).join('\n')).toBe(true);
      expect(res.completed).toEqual(STAGES.map((s) => s.name));
      expect(seenStages).toEqual(STAGES.map((s) => `create pipeline stage: ${s.name}`));

      // Real runAgentLoop commits each stage cleanly to git (init + 8 stage commits = 9)
      const { stdout: gitLogOut } = await execa('git', ['log', '--oneline'], { cwd: repo });
      const commitLines = gitLogOut.trim().split(/\r?\n/);
      expect(commitLines).toHaveLength(9);
      for (const s of STAGES) {
        expect(commitLines.some((l) => l.includes(`copperhead: create pipeline stage: ${s.name}`))).toBe(true);
      }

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

      state.stageToolOverride = (stage) => {
        if (stage !== 'schematic') return null;
        state.schematicHasSymbols = false;
        return [
          {
            id: 'e1',
            name: 'edit_file',
            args: {
              path: 'hardware/board.kicad_sch',
              old_string: '(generator "copperhead-e2e")',
              new_string: '(generator "copperhead-e2e-empty")',
            },
          },
          { id: 'erc1', name: 'run_erc', args: {} },
          { id: 'd1', name: 'check_drift', args: {} },
        ];
      };

      mockMakeProvider.mockImplementation(() => makeScriptedProvider([]));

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
      const schematicStage = STAGES.find((s) => s.name === 'schematic')!;
      expect(await schematicStage.isComplete(repo, 'docs')).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('fails loudly when a stage wedges with outcome=done but unmet contract', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    try {
      state.stageToolOverride = (stage) => {
        if (stage !== 'spec-seed') return null;
        return [
          {
            id: 'w1',
            name: 'write_file',
            args: {
              path: 'docs/SPEC.md',
              content: '# Spec\n\n## Budgets\n\n<!-- TODO -->\n',
            },
          },
          { id: 'd1', name: 'check_drift', args: {} },
        ];
      };

      mockMakeProvider.mockImplementation(() => makeScriptedProvider([]));

      const res = await runCreate({
        repoRoot: repo,
        briefPath: USB_C_BRIEF,
        model: 'gpt-5',
        log: () => {},
      });

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual([]);
      // Control check: isComplete rejects placeholder Budgets and accepts valid SPEC.md
      const specSeed = STAGES.find((s) => s.name === 'spec-seed')!;
      expect(await specSeed.isComplete(repo, 'docs')).toBe(false);
      await writeFile(
        path.join(repo, 'docs', 'SPEC.md'),
        '# USB-C Power Breakout Spec\n\n## Budgets\n\n- Output current: 3A continuous\n',
        'utf8',
      );
      expect(await specSeed.isComplete(repo, 'docs')).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('fails loudly when outputs stage writes no gerbers and never reaches devplan', async () => {
    const { repo, cleanup } = await createTempGitRepo();
    try {
      state.stageToolOverride = (stage) => {
        if (stage !== 'outputs') return null;
        return [
          {
            id: 'w1',
            name: 'write_file',
            args: {
              path: 'outputs/README.txt',
              content: 'placeholder without gerbers',
            },
          },
        ];
      };

      mockMakeProvider.mockImplementation(() => makeScriptedProvider([]));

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
      const outputsStage = STAGES.find((s) => s.name === 'outputs')!;
      expect(await outputsStage.isComplete(repo, 'docs')).toBe(false);
    } finally {
      await cleanup();
    }
  });
});
