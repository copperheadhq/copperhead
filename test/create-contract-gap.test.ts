import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execa } from 'execa';
import type { RunOptions, RunResult } from '../src/agent/loop.js';
import { seededKicadConfig, tempFixtureRepo } from './helpers.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';

// A fresh create run scaffolds its KiCad project at the schematic stage, which writes
// the schematic path into the config AFTER runCreate loaded it. The contract-gap
// message for that stage must still name the legibility findings: it is what the
// recovery diagnosis and the operator read.
const mockRunAgentLoop = vi.hoisted(() => vi.fn<(opts: RunOptions) => Promise<RunResult>>());
const mockDiagnose = vi.hoisted(() => vi.fn());

vi.mock('../src/agent/loop.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runAgentLoop: mockRunAgentLoop,
}));
vi.mock('../src/agent/recovery.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  diagnoseStageFailure: mockDiagnose,
  transcriptExcerpt: async () => '',
}));
vi.mock('../src/openspec/cli.js', () => ({ openspecInit: async () => ({ ok: true, output: '' }) }));
vi.mock('../src/commands/check.js', () => ({ runCheck: async () => ({ ok: true }) }));

import { runCreate } from '../src/commands/create.js';

const UGLY = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'legibility', 'ugly.kicad_sch');

function ok(): RunResult {
  return {
    outcome: 'success',
    exitPath: 'done',
    summary: 'mock',
    transcriptDir: '',
    filesTouched: [],
    commit: null,
    stats: { exitPath: 'done', turnsUsed: 1, maxTurns: 40, repairCyclesUsed: 0, maxRepairCycles: 5, tokensIn: 1, tokensOut: 1, perTurn: [], durationMs: 1 },
    cacheHits: 0,
  };
}

let prevKey: string | undefined;
let seeded: { dir: string; cleanup: () => Promise<void> };
beforeAll(async () => {
  seeded = await seededKicadConfig((await footprintSearchDirs())[0]!);
}, 120_000);
afterAll(async () => {
  await seeded.cleanup();
});
beforeEach(() => {
  mockRunAgentLoop.mockReset();
  mockDiagnose.mockReset();
  mockDiagnose.mockResolvedValue({ verdict: 'abort', reason: 'stop here' });
  vi.stubEnv('KICAD_CONFIG_HOME', seeded.dir);
  prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-dummy';
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevKey;
});

describe('the schematic stage contract-gap message on a fresh run', () => {
  it('names the legibility findings although the project was scaffolded after the config was loaded', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      // a project with no KiCad files yet: the schematic stage scaffolds them
      await rm(path.join(repo, 'hardware'), { recursive: true, force: true });
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      const brief = path.join(repo, 'brief.md');
      await writeFile(brief, '# tiny keyer\n', 'utf8');
      await execa('git', ['add', '-A'], { cwd: repo });
      await execa('git', ['commit', '-q', '-m', 'no kicad yet'], { cwd: repo });

      mockRunAgentLoop.mockImplementation(async (opts) => {
        const docs = path.join(opts.repoRoot, 'docs');
        await mkdir(docs, { recursive: true });
        if (opts.request.includes('spec-seed')) await writeFile(path.join(docs, 'SPEC.md'), '# s\n\n## Budgets\n\n- sleep_current_uA: 25\n', 'utf8');
        else if (opts.request.includes('architecture')) await writeFile(path.join(docs, 'SUBSYSTEMS.md'), '# s\n\n## Power\n\nLDO regulator.\n', 'utf8');
        else if (opts.request.includes('part-selection')) {
          await writeFile(
            path.join(docs, 'BOM.md'),
            '# b\n\n| Refdes | Value | Footprint | MPN | Rationale |\n|---|---|---|---|---|\n| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL | bias |\n',
            'utf8',
          );
        } else if (opts.request.includes('schematic')) {
          // the stage "finishes" on the scaffolded sheet, replaced by one that breaks the drafting standard
          const cfg = JSON.parse(await readFile(path.join(opts.repoRoot, '.copperhead', 'config.json'), 'utf8')) as { schematic: string };
          await cp(UGLY, path.join(opts.repoRoot, cfg.schematic));
          await cp(path.join(path.dirname(UGLY), 'ugly-sub.kicad_sch'), path.join(opts.repoRoot, 'ugly-sub.kicad_sch'));
        }
        return ok();
      });

      const lines: string[] = [];
      const res = await runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });
      expect(res.ok).toBe(false);
      const out = lines.join('\n');
      expect(out).toMatch(/schematic stage contract is not met: \d+ error-severity legibility finding\(s\) remain/);
      expect(out).not.toContain('no usable artifact was produced');
    } finally {
      await cleanup();
    }
  }, 60000);
});
