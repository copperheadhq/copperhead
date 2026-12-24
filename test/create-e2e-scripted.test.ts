import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import type { Msg, Provider, ToolSchema, Turn } from '../src/agent/types.js';

/**
 * End-to-end coverage of the 8-stage `copperhead create` pipeline (#66).
 *
 * Drives the REAL `runCreate` orchestration and the REAL `runAgentLoop`
 * (proposal gating, edit tools, obligations ledger, finish gate, commit) from
 * an empty repo with only a brief. A scripted provider stands in for the model
 * and the `kicad-cli` boundary is stubbed (no KiCad install or API key needed),
 * including the stage gates that would call it (ERC, DRC, netlist export, fab
 * export).
 *
 * Fails loudly when:
 * - a stage finishes "done" without producing its artifact (the pipeline must
 *   stop, not advance),
 * - a clean ERC on a zero-symbol schematic would let stage 4 resume-complete
 *   (false-green gate),
 * - the final stage is not reached / not committed.
 */

type Step = {
  tool: string;
  args: Record<string, unknown> | (() => Record<string, unknown> | Promise<Record<string, unknown>>);
  text?: string;
};

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYMLIB = path.join(ROOT, 'test', 'fixtures', 'symlib');
const DRAFT_FIXTURE = path.join(ROOT, 'test', 'fixtures', 'draft');

const STAGE_NAMES = ['spec-seed', 'architecture', 'part-selection', 'schematic', 'layout-draft', 'outputs', 'firmware', 'devplan'];

const STUB = vi.hoisted(() => ({
  /** installed per test: the Provider that stands in for the model. */
  provider: null as null | {
    name: string;
    chat: (messages: unknown[], tools: unknown[]) => Promise<unknown>;
    close?: () => Promise<void>;
  },
  /** what mocked `exportNetlist` returns (the drafted schematic's netlist). */
  netlist: '',
  /** how many unrouted connections the mocked DRC reports. */
  unrouted: 4,
  /** every mocked `exportFab` call's output dir. */
  fabDirs: [] as string[],
}));

vi.mock('../src/openspec/cli.js', () => ({ openspecInit: async () => ({ ok: true, output: '' }) }));
vi.mock('../src/commands/check.js', () => ({ runCheck: async () => ({ ok: true }) }));
vi.mock('../src/agent/providers/openai.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  OpenAIProvider: class {
    name = 'scripted';
    async chat(messages: Msg[], tools: ToolSchema[]): Promise<Turn> {
      if (!STUB.provider) throw new Error('test: no scripted provider installed');
      return (await STUB.provider.chat(messages, tools)) as Turn;
    }
    async close() {}
  },
}));
vi.mock('../src/kicad/cli.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runErc: async () => ({ ok: true, source: 'erc' as const, violations: [] }),
  runDrc: async () => ({
    ok: true,
    source: 'drc' as const,
    violations: [],
    unrouted: STUB.unrouted,
    unroutedConnections: [],
  }),
  exportNetlist: async () => STUB.netlist,
  kicadLoadError: async () => null,
  exportSvg: async (_kind: 'sch' | 'pcb', _file: string, outDir: string) => outDir,
  exportFab: async (_pcb: string, _sch: string | null, outDir: string) => {
    STUB.fabDirs.push(outDir);
    await mkdir(path.join(outDir, 'gerbers'), { recursive: true });
    await mkdir(path.join(outDir, 'renders'), { recursive: true });
    await writeFile(path.join(outDir, 'gerbers', 'demo-F_Cu.gbr'), 'G04 Gerber*\nM02*\n', 'utf8');
    await writeFile(path.join(outDir, 'gerbers', 'demo-B_Cu.gbr'), 'G04 Gerber*\nM02*\n', 'utf8');
    await writeFile(path.join(outDir, 'gerbers', 'demo-PTH.drl'), 'M48\n', 'utf8');
    await writeFile(path.join(outDir, 'outline.dxf'), '0\nSECTION\n', 'utf8');
    await writeFile(path.join(outDir, 'board.step'), 'ISO-10303-21;\n', 'utf8');
    await writeFile(path.join(outDir, 'board.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n', 'utf8');
    await writeFile(path.join(outDir, 'renders', 'demo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n', 'utf8');
    return { produced: ['gerbers', 'drill', 'outline.dxf', 'board.step', 'board.svg', 'schematic.svg'], failed: [] };
  },
}));
vi.mock('../src/routing-engine/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  discoverRouter: async () => ({
    ok: false,
    engine: 'freerouting',
    missing: [
      { what: 'java', why: 'java not found on PATH', hint: 'install Java 25 or later' },
      { what: 'freerouting', why: 'no freerouting jar configured', hint: 'set router.freeroutingJar' },
      { what: 'pcbnew', why: "KiCad's python was not found", hint: 'install KiCad 8 or later' },
    ],
  }),
}));

import { runCreate, STAGES } from '../src/commands/create.js';
import { checkLegibility } from '../src/kicad/legibility.js';

/** Scripted provider: one tool call per turn, selected by stage number in the first user message. */
function makeScripted(scripts: Record<number, Step[]>): { provider: Provider; calls: { stage: number; tool: string }[] } {
  let stage = -1;
  let cursor = 0;
  const calls: { stage: number; tool: string }[] = [];
  const lastTool = (messages: Msg[]): string => {
    const t = [...messages].reverse().find((m) => m.role === 'tool');
    return t && 'content' in t ? String(t.content).slice(0, 900) : '(no tool result yet)';
  };
  const provider: Provider = {
    name: 'scripted',
    chat: async (messages: Msg[], tools: ToolSchema[]): Promise<Turn> => {
      const firstUser = messages.find((m) => m.role === 'user');
      const m = /^Stage (\d+)/.exec(firstUser && 'content' in firstUser ? String(firstUser.content) : '');
      if (!m) throw new Error('scripted provider: no "Stage N" prompt found');
      const s = Number(m[1]);
      if (s !== stage) {
        stage = s;
        cursor = 0;
      }
      const step = scripts[s]?.[cursor];
      if (!step) {
        throw new Error(`scripted provider: stage ${s} has no step ${cursor + 1}; last tool result: ${lastTool(messages)}`);
      }
      cursor++;
      if (step.tool === 'no-tool') {
        calls.push({ stage: s, tool: step.tool });
        return { text: step.text ?? 'still thinking', toolCalls: [], usage: { inputTokens: 10, outputTokens: 10 } };
      }
      const names = tools.map((t) => t.name);
      if (!names.includes(step.tool)) {
        throw new Error(
          `scripted provider: stage ${s} step ${cursor} wants "${step.tool}" but the advertised tools are ${names.join(', ')}; last tool result: ${lastTool(messages)}`,
        );
      }
      calls.push({ stage: s, tool: step.tool });
      const args = typeof step.args === 'function' ? await step.args() : step.args;
      return {
        text: step.text ?? null,
        toolCalls: [{ id: `call-${s}-${cursor}`, name: step.tool, args }],
        usage: { inputTokens: 10, outputTokens: 10 },
      };
    },
  };
  return { provider, calls };
}

function mod(name: string, pads: string[]): string {
  const NL = String.fromCharCode(10);
  const lines = [
    `(footprint "${name}" (version 20240108) (generator "test") (layer "F.Cu")`,
    '  (fp_text reference "REF**" (at 0 -1) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))',
    '  (fp_text value "VAL**" (at 0 1) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))',
    ...pads.map((p) => `  (pad "${p}" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))`),
  ];
  return lines.join(NL) + NL + ')' + NL;
}

const SPEC_MD = `# Demo board

## What it is

A tiny 3.3 V board with an MCU, a divider and a decoupling capacitor.

## Budgets

- vcc_V: 3.3
- sleep_current_uA: 25
`;
const SUBSYSTEMS_MD = `# Subsystems

## Power

Input connector and rails.

## MCU

The microcontroller, its divider, and decoupling.
`;
const MANIFEST = {
  version: 1,
  parts: [
    {
      ref: 'J1',
      value: 'Conn_01x03',
      libId: 'CopperConn:Conn_01x03',
      footprint: 'Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical',
      mpn: 'PINHD-1X3',
      group: 'Power',
      rationale: 'power and signal input',
    },
    {
      ref: 'U1',
      value: 'MCU8',
      libId: 'CopperMCU:MCU8',
      footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm',
      mpn: 'MCU8-SOIC',
      group: 'MCU',
      rationale: 'controller',
    },
    { ref: 'R1', value: '10k', package: '0603', group: 'MCU' },
    { ref: 'R2', value: '10k', package: '0603', group: 'MCU' },
    { ref: 'C1', value: '100n', package: '0402', group: 'MCU' },
  ],
};
const NETLIST = `(export (version "E")
  (components
    (comp (ref "J1") (value "Conn_01x03") (footprint "Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical") (sheetpath (names "/") (tstamps "/")) (tstamps "00000000-0000-4000-8000-000000000001"))
    (comp (ref "U1") (value "MCU8") (footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm") (sheetpath (names "/") (tstamps "/")) (tstamps "00000000-0000-4000-8000-000000000002"))
    (comp (ref "R1") (value "10k") (footprint "Resistor_SMD:R_0603_1608Metric") (sheetpath (names "/") (tstamps "/")) (tstamps "00000000-0000-4000-8000-000000000003"))
    (comp (ref "R2") (value "10k") (footprint "Resistor_SMD:R_0603_1608Metric") (sheetpath (names "/") (tstamps "/")) (tstamps "00000000-0000-4000-8000-000000000004"))
    (comp (ref "C1") (value "100n") (footprint "Capacitor_SMD:C_0402_1005Metric") (sheetpath (names "/") (tstamps "/")) (tstamps "00000000-0000-4000-8000-000000000005"))
  )
  (nets
    (net (code "1") (name "VCC") (node (ref "J1") (pin "1")) (node (ref "U1") (pin "1")) (node (ref "C1") (pin "1")))
    (net (code "2") (name "GND") (node (ref "J1") (pin "2")) (node (ref "U1") (pin "2")) (node (ref "R2") (pin "2")) (node (ref "C1") (pin "2")))
    (net (code "3") (name "SIG_IN") (node (ref "J1") (pin "3")) (node (ref "R1") (pin "1")))
    (net (code "4") (name "DIV") (node (ref "R1") (pin "2")) (node (ref "R2") (pin "1")) (node (ref "U1") (pin "3")))
  )
)
`;
const LAYOUT_MD = `# Layout intent

## Draft quality

The placement packs the five parts inside a grown outline; the divider sits beside U1.

Router is unavailable on this machine: Java, freerouting and KiCad's python (pcbnew) are not installed.
Install Java 25 or later, the freerouting jar and KiCad to route the board. 4 connection(s) are still unrouted.
`;
const DEVPLAN_MD = `# Development plan

## Bring-up

1. Apply 3.3 V on VCC at J1.1 and confirm 3.3 V on U1.1.
2. Measure the divider midpoint at R1.2 and confirm half the rail.

## Risks

- The divider tolerances are not specified yet.
`;

let stockDir: string;
let kicadCfg: string;
const dirs: string[] = [];

beforeAll(async () => {
  stockDir = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-stock-'));
  dirs.push(stockDir);
  const libs: [string, string, string[]][] = [
    ['Connector_PinHeader_2.54mm', 'PinHeader_1x03_P2.54mm_Vertical', ['1', '2', '3']],
    ['Package_SO', 'SOIC-8_3.9x4.9mm_P1.27mm', ['1', '2', '3', '4', '5', '6', '7', '8']],
    ['Resistor_SMD', 'R_0603_1608Metric', ['1', '2']],
    ['Capacitor_SMD', 'C_0402_1005Metric', ['1', '2']],
  ];
  for (const [lib, name, pads] of libs) {
    await mkdir(path.join(stockDir, `${lib}.pretty`), { recursive: true });
    await writeFile(path.join(stockDir, `${lib}.pretty`, `${name}.kicad_mod`), mod(name, pads), 'utf8');
  }
  kicadCfg = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-kicadcfg-'));
  dirs.push(kicadCfg);
  vi.stubEnv('KICAD_SYMBOL_DIR', SYMLIB);
  vi.stubEnv('KICAD_FOOTPRINT_DIR', stockDir);
  vi.stubEnv('KICAD_CONFIG_HOME', kicadCfg);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

beforeEach(() => {
  STUB.provider = null;
  STUB.netlist = NETLIST;
  STUB.unrouted = 4;
  STUB.fabDirs = [];
});

/** A fresh repo holding only the brief and the pipeline's own config, committed. */
async function freshRepo(): Promise<{ repo: string; brief: string; cleanup: () => Promise<void> }> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-'));
  await writeFile(path.join(repo, 'brief.md'), '# Demo board\n\nA tiny 3.3 V MCU board.\n', 'utf8');
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await writeFile(
    path.join(repo, '.copperhead', 'config.json'),
    JSON.stringify({ docs: 'docs/', maxTurns: 30, maxStageRetries: 0 }, null, 2) + '\n',
    'utf8',
  );
  await execa('git', ['init', '-q'], { cwd: repo });
  await execa('git', ['config', 'user.email', 'test@copperhead.local'], { cwd: repo });
  await execa('git', ['config', 'user.name', 'copperhead-test'], { cwd: repo });
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-q', '-m', 'brief'], { cwd: repo });
  return { repo, brief: path.join(repo, 'brief.md'), cleanup: () => rm(repo, { recursive: true, force: true }) };
}

function proposal(id: string): Step[] {
  return [
    {
      tool: 'propose_change',
      args: { id, why: `create pipeline: ${id}`, what_changes: `- run the ${id} stage`, tasks: '- [ ] produce the stage artifact' },
    },
    { tool: 'validate_change', args: {} },
  ];
}

/** The full 8-stage script: every stage produces its contract artifact and finishes clean. */
function fullScript(overrides: Partial<Record<number, Step[]>> = {}): Record<number, Step[]> {
  const base: Record<number, Step[]> = {
    1: [
      ...proposal('create-spec-seed'),
      { tool: 'write_file', args: { path: 'docs/SPEC.md', content: SPEC_MD } },
      { tool: 'check_drift', args: {} },
      { tool: 'finish', args: { outcome: 'done', summary: 'seeded the spec' } },
    ],
    2: [
      ...proposal('create-architecture'),
      { tool: 'write_file', args: { path: 'docs/SUBSYSTEMS.md', content: SUBSYSTEMS_MD } },
      { tool: 'check_drift', args: {} },
      { tool: 'finish', args: { outcome: 'done', summary: 'wrote the architecture' } },
    ],
    3: [
      ...proposal('create-part-selection'),
      { tool: 'draft_bom', args: { manifest_json: JSON.stringify(MANIFEST) } },
      { tool: 'check_drift', args: {} },
      { tool: 'finish', args: { outcome: 'done', summary: 'selected the parts' } },
    ],
    4: [
      ...proposal('create-schematic'),
      {
        tool: 'draft_schematic',
        args: async () => ({
          intent_json: await readFile(path.join(DRAFT_FIXTURE, 'schematic.intent.json'), 'utf8'),
        }),
      },
      { tool: 'run_erc', args: {} },
      { tool: 'check_drift', args: {} },
      { tool: 'finish', args: { outcome: 'done', summary: 'drafted the schematic' } },
    ],
    5: [
      ...proposal('create-layout-draft'),
      { tool: 'run_erc', args: {} },
      { tool: 'run_drc', args: {} },
      { tool: 'check_drift', args: {} },
      { tool: 'write_file', args: { path: 'docs/LAYOUT.md', content: LAYOUT_MD } },
      { tool: 'check_drift', args: {} },
      { tool: 'finish', args: { outcome: 'done', summary: 'placed the parts' } },
    ],
    6: [
      ...proposal('create-outputs'),
      { tool: 'export_outputs', args: {} },
      {
        tool: 'write_file',
        args: { path: 'outputs/BOM.csv', content: 'Refdes,MPN,Qty\nU1,MCU8-SOIC,1\nJ1,PINHD-1X3,1\n' },
      },
      { tool: 'finish', args: { outcome: 'done', summary: 'exported the outputs' } },
    ],
    7: [
      ...proposal('create-firmware'),
      { tool: 'write_file', args: { path: 'firmware/pins.h', content: '#pragma once\n#define PIN_VCC 1\n' } },
      { tool: 'write_file', args: { path: 'firmware/main.c', content: 'int main(void) { return 0; }\n' } },
      { tool: 'finish', args: { outcome: 'done', summary: 'scaffolded the firmware' } },
    ],
    8: [
      ...proposal('create-devplan'),
      { tool: 'write_file', args: { path: 'docs/DEVPLAN.md', content: DEVPLAN_MD } },
      { tool: 'check_drift', args: {} },
      { tool: 'finish', args: { outcome: 'done', summary: 'wrote the dev plan' } },
    ],
  };
  return { ...base, ...overrides };
}

async function gitLog(repo: string): Promise<string[]> {
  const { stdout } = await execa('git', ['log', '--format=%s', '--reverse'], { cwd: repo });
  return stdout.trim().split('\n').filter(Boolean);
}

/** Map commit subject -> committed paths, in commit order. */
async function committedFiles(repo: string): Promise<Map<string, string[]>> {
  const { stdout } = await execa('git', ['log', '--reverse', '--name-only', '--format=@@%s@@'], { cwd: repo });
  const map = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^@@(.*)@@$/.exec(line.trim());
    if (m) {
      current = m[1]!;
      map.set(current, []);
    } else if (current && line.trim()) {
      map.get(current)!.push(line.trim());
    }
  }
  return map;
}

describe('create pipeline end to end (brief -> committed final stage)', () => {
  it('runs all 8 stages to a clean, committed devplan and exits ok', async () => {
    const { repo, brief, cleanup } = await freshRepo();
    try {
      const scripted = makeScripted(fullScript());
      STUB.provider = scripted.provider as unknown as typeof STUB.provider;
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });

      expect(res.ok, lines.join('\n')).toBe(true);
      expect(res.completed).toEqual(STAGE_NAMES);

      // 8 stage commits, one per stage, in pipeline order (and nothing else)
      const subjects = await gitLog(repo);
      expect(subjects).toEqual(['brief', ...STAGE_NAMES.map((n) => `copperhead: create pipeline stage: ${n}`)]);

      // the final stage's artifact is committed, not left on the tree
      expect(await readFile(path.join(repo, 'docs', 'DEVPLAN.md'), 'utf8')).toContain('## Bring-up');
      const { stdout: status } = await execa('git', ['status', '--porcelain'], { cwd: repo });
      expect(status.trim()).toBe('');

      // the scripted agent never skipped the proposal gate: every stage proposed and validated first
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const stageCalls = scripted.calls.filter((c) => c.stage === n).map((c) => c.tool);
        expect(stageCalls.slice(0, 2), `stage ${n}`).toEqual(['propose_change', 'validate_change']);
        expect(stageCalls.at(-1), `stage ${n}`).toBe('finish');
      }

      // each stage commit carries its own contract artifact
      const files = await committedFiles(repo);
      const stageFiles = (name: string): string[] => files.get(`copperhead: create pipeline stage: ${name}`) ?? [];
      expect(stageFiles('spec-seed')).toContain('docs/SPEC.md');
      expect(stageFiles('architecture')).toContain('docs/SUBSYSTEMS.md');
      expect(stageFiles('part-selection')).toEqual(expect.arrayContaining(['docs/parts.intent.json', 'docs/BOM.md']));
      expect(stageFiles('schematic')).toEqual(expect.arrayContaining(['demo-board.kicad_sch', 'schematic.intent.json']));
      expect(stageFiles('layout-draft')).toEqual(expect.arrayContaining(['demo-board.kicad_pcb', 'docs/LAYOUT.md']));
      expect(stageFiles('outputs')).toEqual(
        expect.arrayContaining(['outputs/BOM.csv', 'outputs/gerbers/demo-F_Cu.gbr', 'outputs/outline.dxf', 'outputs/board.step']),
      );
      expect(stageFiles('firmware')).toEqual(expect.arrayContaining(['firmware/pins.h', 'firmware/main.c']));
      expect(stageFiles('devplan')).toContain('docs/DEVPLAN.md');

      // the fab export produced files before the stage committed
      expect(STUB.fabDirs.length).toBe(1);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('stops loudly when a stage finishes "done" without producing its artifact (wedged stage)', async () => {
    const { repo, brief, cleanup } = await freshRepo();
    try {
      const scripted = makeScripted(
        fullScript({
          1: [
            ...proposal('create-spec-seed'),
            // no docs/SPEC.md written: the run reports done, the contract is not met
            { tool: 'finish', args: { outcome: 'done', summary: 'spec seeded' } },
          ],
        }),
      );
      STUB.provider = scripted.provider as unknown as typeof STUB.provider;
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });
      const out = lines.join('\n');

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual([]);
      expect(out).toContain('the stage completion contract is not met');
      expect(out).toMatch(/stopped at stage 1\/8 \(spec-seed\)/);
      // the pipeline stopped at spec-seed; architecture never ran
      expect(scripted.calls.some((c) => c.stage === 2)).toBe(false);
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('a zero-symbol schematic that is ERC-clean, drift-clean and legibility-clean is still not complete (false-green gate)', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-e2e-empty-sch-'));
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await mkdir(path.join(repo, 'docs'), { recursive: true });
      await writeFile(
        path.join(repo, '.copperhead', 'config.json'),
        JSON.stringify({ docs: 'docs/', schematic: 'demo-board.kicad_sch', board: 'demo-board.kicad_pcb' }, null, 2) + '\n',
        'utf8',
      );
      await writeFile(
        path.join(repo, 'docs', 'BOM.md'),
        '# BOM\n\n| Refdes | Value | Footprint | MPN | Rationale |\n| --- | --- | --- | --- | --- |\n| R1 | 10k | Resistor_SMD:R_0603_1608Metric | UNVERIFIED | bias |\n',
        'utf8',
      );
      // The bootstrapped empty sheet with a filled title block: zero symbols, yet
      // the legibility checker has nothing to flag, and the mocked ERC is clean.
      await writeFile(
        path.join(repo, 'demo-board.kicad_sch'),
        `(kicad_sch
	(version 20231120)
	(generator "copperhead-draft")
	(generator_version "0")
	(uuid "11111111-1111-4111-8111-111111111111")
	(paper "A4")
	(title_block
		(title "Demo")
		(date "2026-12-23")
		(rev "A")
	)
	(lib_symbols)
	(sheet_instances
		(path "/" (page "1"))
	)
)
`,
        'utf8',
      );
      const leg = await checkLegibility(path.join(repo, 'demo-board.kicad_sch'), { docsDir: path.join(repo, 'docs') });
      expect(leg.counts.error).toBe(0);
      const schematic = STAGES.find((s) => s.name === 'schematic')!;
      expect(await schematic.isComplete(repo, 'docs/')).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('does not let a clean ERC on a zero-symbol schematic complete stage 4 (false-green gate)', async () => {
    const { repo, brief, cleanup } = await freshRepo();
    try {
      // Stages 1-3 succeed; stage 4 reports done without drafting anything: the
      // bootstrapped schematic has zero symbols while mocked ERC says clean.
      const scripted = makeScripted(
        fullScript({
          4: [
            ...proposal('create-schematic'),
            { tool: 'run_erc', args: {} },
            { tool: 'finish', args: { outcome: 'done', summary: 'schematic done' } },
          ],
        }),
      );
      STUB.provider = scripted.provider as unknown as typeof STUB.provider;
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });
      const out = lines.join('\n');

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual(['spec-seed', 'architecture', 'part-selection']);
      expect(out).toMatch(/stopped at stage 4\/8 \(schematic\)/);
      // stage 5 never ran against the empty sheet
      expect(scripted.calls.some((c) => c.stage === 5)).toBe(false);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('fails loudly when the provider wedges (three tool-less turns in a row)', async () => {
    const { repo, brief, cleanup } = await freshRepo();
    try {
      const scripted = makeScripted(
        fullScript({
          1: [
            { tool: 'no-tool', args: {}, text: 'looking at the brief' },
            { tool: 'no-tool', args: {}, text: 'still looking at the brief' },
            { tool: 'no-tool', args: {}, text: 'thinking about the brief' },
          ],
        }),
      );
      STUB.provider = scripted.provider as unknown as typeof STUB.provider;
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });
      const out = lines.join('\n');

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual([]);
      expect(out).toContain('model stopped calling tools without finishing');
      expect(out).toMatch(/stopped at stage 1\/8 \(spec-seed\)/);
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('stops before "ok" when the final stage contract is not met (missing Bring-up)', async () => {
    const { repo, brief, cleanup } = await freshRepo();
    try {
      const scripted = makeScripted(
        fullScript({
          8: [
            ...proposal('create-devplan'),
            { tool: 'write_file', args: { path: 'docs/DEVPLAN.md', content: '# Development plan\n\n## Bring-up\n\nTBD\n' } },
            { tool: 'check_drift', args: {} },
            { tool: 'finish', args: { outcome: 'done', summary: 'wrote the dev plan' } },
          ],
        }),
      );
      STUB.provider = scripted.provider as unknown as typeof STUB.provider;
      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });
      const out = lines.join('\n');

      expect(res.ok).toBe(false);
      expect(res.completed).toEqual(STAGE_NAMES.slice(0, 7));
      expect(out).toContain('has a "## Bring-up" heading with nothing under it');
      expect(out).toMatch(/stopped at stage 8\/8 \(devplan\)/);
    } finally {
      await cleanup();
    }
  }, 180_000);
});
