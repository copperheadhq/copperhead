import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import type { RunOptions } from '../src/agent/loop.js';
import { bootstrapKicadProject } from '../src/kicad/bootstrap.js';
import { draftSchematic } from '../src/kicad/draft/draft.js';
import { boardFootprints } from '../src/kicad/populate.js';
import { footprintSearchDirs } from '../src/kicad/footprints.js';
import { saveConstraint } from '../src/memory/constraints.js';
import { runDrc } from '../src/kicad/cli.js';
import type { KicadPython, RouterAdapter, RouterAvailability } from '../src/routing-engine/types.js';
import { seededKicadConfig } from './helpers.js';

/**
 * add-autoroute-stage design D6, AC-24.10 to AC-24.17: create's layout-draft
 * stage routes the placed board after the agent's attempt passes, keeps only a
 * complete clean route, and hands a partial route back to the next attempt.
 * The agent loop is scripted; the routing engine is real (KiCad's pcbnew and
 * kicad-cli) with a fake router that hands back a recorded session.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRAFT_FIXTURE = path.join(ROOT, 'test', 'fixtures', 'draft');
const ROUTE_FIXTURE = path.join(ROOT, 'test', 'fixtures', 'route');
const SYMLIB = path.join(ROOT, 'test', 'fixtures', 'symlib');
const SCH = 'demo-board.kicad_sch';
const PCB = 'demo-board.kicad_pcb';

type Attempt = (opts: RunOptions) => Promise<'success' | 'failure'>;
const layout = vi.hoisted(() => ({ attempts: [] as Attempt[], calls: [] as RunOptions[] }));
const verdict = vi.hoisted(() => ({ value: 'abort' as 'retry' | 'abort' }));
const routing = vi.hoisted(() => ({
  available: true,
  sessions: [] as string[],
  routeCalls: 0,
  python: null as KicadPython | null,
  /** The engine could not refill the pours (an older kicad-cli), which CI's KiCad never hits. */
  stale: null as string | null,
  /** The engine counted nothing unrouted before routing, once it refilled the pours the placed board stores stale. */
  refilled: false,
  /** The engine found nothing to route and left the board as it was. */
  unchanged: false,
  /** The next DRC fails (kicad-cli crashed), as the placed board's own check may. */
  failNextDrc: false,
  /** The router connected nothing: the board comes back as it went in, with the connections its session leaves unrouted before and after. */
  noProgress: false,
}));

vi.mock('../src/kicad/cli.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/kicad/cli.js')>();
  return {
    ...real,
    runDrc: async (...a: Parameters<typeof real.runDrc>) => {
      if (routing.failNextDrc) {
        routing.failNextDrc = false;
        throw new Error('kicad-cli crashed');
      }
      return real.runDrc(...a);
    },
  };
});

vi.mock('../src/agent/loop.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  makeProvider: async () => ({ name: 'mock', close: async () => {} }),
  runAgentLoop: vi.fn(async (opts: RunOptions) => {
    // stages after layout-draft are out of scope here: they fail, and the abort verdict stops the pipeline
    const isLayout = opts.request.includes('layout-draft');
    if (isLayout) layout.calls.push(opts);
    const next = isLayout ? layout.attempts.shift() : undefined;
    const outcome = next ? await next(opts) : 'failure';
    return {
      outcome,
      exitPath: outcome === 'success' ? 'done' : 'gate-failed',
      summary: 'mocked',
      transcriptDir: '',
      filesTouched: [],
      commit: null,
      stats: { turnsUsed: 1, tokensIn: 0, tokensOut: 0 },
      cacheHits: 0,
    };
  }),
}));
vi.mock('../src/agent/recovery.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  transcriptExcerpt: async () => '',
  symbolAvailabilityFacts: async () => '',
  diagnoseStageFailure: async () => ({ verdict: verdict.value, reason: 'mocked', guidance: 'mocked guidance' }),
}));
vi.mock('../src/openspec/cli.js', () => ({ openspecInit: async () => ({ ok: true, output: 'mocked' }) }));
vi.mock('../src/commands/check.js', () => ({ runCheck: async () => ({ ok: true }) }));
vi.mock('../src/routing-engine/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/routing-engine/index.js')>();
  const fake: RouterAdapter = {
    name: 'fake',
    discover: async () => ({ ok: true, version: 'fake-1' }),
    route: async (_dsn, ses) => {
      const session = routing.sessions.shift() ?? 'routed.ses';
      await copyFile(path.join(ROUTE_FIXTURE, session), ses);
      return { version: 'fake-1', exitCode: 0, outputTail: '' };
    },
  };
  const available = (): RouterAvailability =>
    routing.available
      ? { ok: true, engine: 'fake', version: 'fake-1', python: routing.python! }
      : { ok: false, engine: 'freerouting', missing: [{ what: 'java', why: 'no Java runtime was found', hint: 'install a Java runtime' }] };
  return {
    ...real,
    discoverRouter: async () => available(),
    routeBoard: async (...args: Parameters<typeof real.routeBoard>) => {
      routing.routeCalls++;
      const r = await real.routeBoard(args[0], args[1], { ...args[2], adapter: fake, availability: available() });
      if (routing.noProgress) return { ...r, text: args[1]!, unroutedBefore: r.unroutedAfter, added: { segments: 0, arcs: 0, vias: 0 }, introduced: [] };
      if (routing.unchanged) return { ...r, text: args[1]!, unroutedBefore: 0, unroutedAfter: 0, outcome: 'routed' as const, added: { segments: 0, arcs: 0, vias: 0 }, introduced: [] };
      const counted = routing.refilled ? { ...r, unroutedBefore: 0 } : r;
      return routing.stale ? { ...counted, fillsRefreshed: false, fillsNotRefreshed: routing.stale } : counted;
    },
  };
});

import { runCreate } from '../src/commands/create.js';
import { routeAfterPlacement } from '../src/commands/layout-route.js';
import { loadConfig } from '../src/config.js';
import { findKicadPython } from '../src/routing-engine/discovery.js';
import { routerEnv } from '../src/routing-engine/process.js';

/** A git repo whose first four stages are complete, so `create` resumes at layout-draft. */
async function projectAtLayoutDraft(): Promise<{ repo: string; brief: string; cleanup: () => Promise<void> }> {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-autoroute-'));
  await mkdir(path.join(repo, '.copperhead'), { recursive: true });
  await bootstrapKicadProject(repo, '# Demo board');
  await cp(path.join(DRAFT_FIXTURE, 'schematic.intent.json'), path.join(repo, 'schematic.intent.json'));
  await cp(path.join(DRAFT_FIXTURE, 'docs'), path.join(repo, 'docs'), { recursive: true });
  const res = await draftSchematic({ repoRoot: repo, schematic: SCH, intentPath: 'schematic.intent.json', docsDir: path.join(repo, 'docs'), symbolDirs: [SYMLIB] });
  if (!res.ok) throw new Error(res.message);
  await writeFile(path.join(repo, 'docs', 'SPEC.md'), '# Demo board\n\n## Budgets\n\n- sleep_current_uA: 25\n', 'utf8');
  const bom = path.join(repo, 'docs', 'BOM.md');
  await writeFile(bom, (await readFile(bom, 'utf8')).replace('| R1 | 10k | Resistor_SMD:R_0603_1608Metric | UNVERIFIED |', '| R1 | 10k | Resistor_SMD:R_0603_1608Metric | RC0603FR-0710KL |'), 'utf8');
  const brief = path.join(repo, 'brief.md');
  await writeFile(brief, '# Demo board\n', 'utf8');
  await writeFile(path.join(repo, '.gitignore'), '.env\n.copperhead/runs/\n', 'utf8');
  await execa('git', ['init', '-q'], { cwd: repo });
  await execa('git', ['config', 'user.email', 'test@copperhead.local'], { cwd: repo });
  await execa('git', ['config', 'user.name', 'copperhead-test'], { cwd: repo });
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-q', '-m', 'stages 1-4'], { cwd: repo });
  return { repo, brief, cleanup: () => rm(repo, { recursive: true, force: true }) };
}

/**
 * An attempt that leaves the populated placement as it is, writes Draft
 * quality, and commits (as a finished run does). `{unrouted}` in the text
 * becomes the board's unrouted count, as an agent reads it from run_drc.
 */
const place =
  (draftQuality = 'Grid placement from populate; connectors not yet on edges.'): Attempt =>
  async (opts) => {
    const text = draftQuality.includes('{unrouted}')
      ? draftQuality.replace('{unrouted}', String((await runDrc(path.join(opts.repoRoot, PCB))).unrouted ?? 0))
      : draftQuality;
    await writeFile(path.join(opts.repoRoot, 'docs', 'LAYOUT.md'), `# Layout\n\n## Draft quality\n\n${text}\n`, 'utf8');
    await execa('git', ['add', '-A'], { cwd: opts.repoRoot });
    await execa('git', ['commit', '-q', '--allow-empty', '-m', 'layout attempt'], { cwd: opts.repoRoot });
    return 'success';
  };

const run = (repo: string, brief: string, lines: string[] = []): ReturnType<typeof runCreate> =>
  runCreate({ repoRoot: repo, briefPath: brief, model: 'gpt-5', log: (l) => lines.push(l) });

const copperCount = (board: string): number => (board.match(/^\t\((?:segment|arc|via)$/gm) ?? []).length;
const head = async (repo: string, file: string): Promise<string> =>
  (await execa('git', ['show', `HEAD:${file}`], { cwd: repo, stripFinalNewline: false })).stdout;

describe('create layout-draft routes the placed board (AC-24.10 to AC-24.17)', () => {
  let seeded: { dir: string; cleanup: () => Promise<void> };
  beforeAll(async () => {
    seeded = await seededKicadConfig((await footprintSearchDirs())[0]!);
    const found = await findKicadPython(routerEnv());
    routing.python = found.ok ? found.python : null;
  }, 120_000);
  afterAll(async () => {
    await seeded.cleanup();
  });
  beforeEach(() => {
    vi.stubEnv('KICAD_SYMBOL_DIR', SYMLIB);
    vi.stubEnv('KICAD_CONFIG_HOME', seeded.dir);
    layout.attempts = [];
    layout.calls = [];
    verdict.value = 'abort';
    routing.available = true;
    routing.sessions = [];
    routing.routeCalls = 0;
    routing.stale = null;
    routing.refilled = false;
    routing.unchanged = false;
    routing.failNextDrc = false;
    routing.noProgress = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('routes after a passing placement, commits the routed board, and completes (AC-24.10, AC-24.12)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      layout.attempts = [place()];
      const lines: string[] = [];
      const res = await run(repo, brief, lines);
      expect(res.completed).toContain('layout-draft');
      expect(layout.calls).toHaveLength(1);
      expect(routing.routeCalls).toBe(1);
      const board = await readFile(path.join(repo, PCB), 'utf8');
      expect(copperCount(board)).toBe(29);
      expect(await head(repo, PCB)).toBe(board);
      expect((await execa('git', ['log', '-1', '--format=%s'], { cwd: repo })).stdout).toBe('copperhead: layout-draft — autorouted with fake fake-1');
      const md = await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8');
      expect(md).toMatch(/## Draft quality\n\nGrid placement from populate; connectors not yet on edges\.\n\n- \*\*Autorouted\*\* by fake fake-1 .*24 track segment\(s\) and 5 via\(s\) added; zero unrouted connections; DRC clean/);
      // the routing commit carries its own CHANGELOG entry, in that commit (review #545, finding 9)
      const changelog = (await execa('git', ['show', 'HEAD:docs/CHANGELOG.md'], { cwd: repo })).stdout;
      expect(changelog).toMatch(/## \d{4}-\d{2}-\d{2} — layout-draft: autorouted with fake fake-1\n\n- Change: n\/a\n- Files: demo-board\.kicad_pcb, docs\/LAYOUT\.md\n- Verification: 24 track segment\(s\) and 5 via\(s\) added by the router; \d+ connection\(s\) routed, zero unrouted; DRC clean/);
      // the agent was told routing happens after its placement
      expect(layout.calls[0]!.stagePrompt).toContain('## Routing on this machine\nThe router (fake fake-1) is available.');
      expect(layout.calls[0]!.stagePrompt).not.toContain('Route power and short critical nets');
      // and that auto_route is not its tool, since the pipeline routes (AC-24.33)
      expect(Object.keys(layout.calls[0]!.withheldTools ?? {})).toEqual(['auto_route']);
      expect(layout.calls[0]!.withheldTools!.auto_route).toContain('the pipeline routes the board after you finish');
      expect(lines.some((l) => l.includes('routed: ') && l.includes('DRC clean'))).toBe(true);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('Draft quality warns when the pours could not be refilled around the route (review #545, finding 2)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      routing.stale = 'kicad-cli 8 has no --refill-zones';
      layout.attempts = [place()];
      expect((await run(repo, brief)).completed).toContain('layout-draft');
      const md = await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8');
      expect(md).toMatch(/- \*\*Autorouted\*\* by fake fake-1 .*; DRC clean\..* the pours could not be refilled around the route \(kicad-cli 8 has no --refill-zones\)/);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('never routes after a failing attempt (AC-24.11)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      layout.attempts = [async () => 'failure'];
      await run(repo, brief);
      expect(routing.routeCalls).toBe(0);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('a board already fully routed in the run is accepted as it is: no router run, label, CHANGELOG entry or commit (Codex and review #545)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      layout.attempts = [place()];
      expect((await run(repo, brief)).completed).toContain('layout-draft');
      const commits = async (): Promise<string> => (await execa('git', ['rev-list', '--count', 'HEAD'], { cwd: repo })).stdout;
      const [count, md, changelog, routeCalls] = [await commits(), await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8'), await readFile(path.join(repo, 'docs', 'CHANGELOG.md'), 'utf8'), routing.routeCalls];
      // route the routed board again, as after the agent's own auto_route: nothing is left
      const runDir = await mkdtemp(path.join(tmpdir(), 'copperhead-route-again-'));
      const lines: string[] = [];
      const step = await routeAfterPlacement({ repoRoot: repo, config: await loadConfig(repo), runDir, log: (l) => lines.push(l) });
      expect(step).toEqual({ status: 'routed' });
      expect(routing.routeCalls).toBe(routeCalls);
      expect(await commits()).toBe(count);
      expect(await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8')).toBe(md);
      expect(await readFile(path.join(repo, 'docs', 'CHANGELOG.md'), 'utf8')).toBe(changelog);
      expect(lines).toEqual(['routed: the placed board has no unrouted connection, so the router did not run']);
      await rm(runDir, { recursive: true, force: true });
    } finally {
      await cleanup();
    }
  }, 600_000);

  it('when the placed board cannot be checked and routing changes nothing, nothing is labelled or committed (/ship finding 6)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      layout.attempts = [place()];
      expect((await run(repo, brief)).completed).toContain('layout-draft');
      const commits = async (): Promise<string> => (await execa('git', ['rev-list', '--count', 'HEAD'], { cwd: repo })).stdout;
      const [count, md, changelog, board] = [await commits(), await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8'), await readFile(path.join(repo, 'docs', 'CHANGELOG.md'), 'utf8'), await readFile(path.join(repo, PCB), 'utf8')];
      routing.failNextDrc = true;
      routing.unchanged = true;
      const runDir = await mkdtemp(path.join(tmpdir(), 'copperhead-route-unchanged-'));
      const lines: string[] = [];
      const step = await routeAfterPlacement({ repoRoot: repo, config: await loadConfig(repo), runDir, log: (l) => lines.push(l) });
      expect(step).toEqual({ status: 'routed' });
      expect(await commits()).toBe(count);
      expect(await readFile(path.join(repo, PCB), 'utf8')).toBe(board);
      expect(await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8')).toBe(md);
      expect(await readFile(path.join(repo, 'docs', 'CHANGELOG.md'), 'utf8')).toBe(changelog);
      expect(lines).toEqual(['routed: the board has no unrouted connection, and routing left it unchanged']);
      await rm(runDir, { recursive: true, force: true });
    } finally {
      await cleanup();
    }
  }, 600_000);

  it('a board whose pours only connect it once refilled is written, labelled and committed, and the stage completes (review #545, fourth pass)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      // in place the board shows unrouted connections; the engine, on refilled pours, counts none
      routing.refilled = true;
      layout.attempts = [place()];
      const lines: string[] = [];
      const res = await run(repo, brief, lines);
      expect(routing.routeCalls).toBe(1);
      expect(res.completed).toContain('layout-draft');
      const board = await readFile(path.join(repo, PCB), 'utf8');
      expect(copperCount(board)).toBe(29);
      expect(await head(repo, PCB)).toBe(board);
      expect((await runDrc(path.join(repo, PCB))).unrouted ?? 0).toBe(0);
      expect((await execa('git', ['log', '-1', '--format=%s'], { cwd: repo })).stdout).toBe('copperhead: layout-draft — autorouted with fake fake-1');
      expect(await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8')).toMatch(/- \*\*Autorouted\*\* by fake fake-1 .*zero unrouted connections; DRC clean/);
      expect(lines.some((l) => l.includes('did not run') || l.includes('nothing was written'))).toBe(false);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('a clean partial route is written, names what is left in Draft quality, and completes the stage (AC-24.13)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      routing.sessions = ['partial.ses'];
      layout.attempts = [place()];
      const res = await run(repo, brief);
      expect(res.completed).toContain('layout-draft');
      expect(routing.routeCalls).toBe(1);
      // the routed copper is committed, with what is left named in Draft quality and the CHANGELOG
      const board = await readFile(path.join(repo, PCB), 'utf8');
      expect(copperCount(board)).toBeGreaterThan(0);
      expect(await head(repo, PCB)).toBe(board);
      expect((await execa('git', ['log', '-1', '--format=%s'], { cwd: repo })).stdout).toBe('copperhead: layout-draft — autorouted with fake fake-1 (2 unrouted)');
      const md = await readFile(path.join(repo, 'docs', 'LAYOUT.md'), 'utf8');
      expect(md).toMatch(/- \*\*Autorouted, partially\*\* by fake fake-1 .*; 2 connection\(s\) still unrouted \(.*SIG_IN: J1\.3 to R1\.1.*\); DRC clean\. Route those by hand/);
      const changelog = (await execa('git', ['show', 'HEAD:docs/CHANGELOG.md'], { cwd: repo })).stdout;
      expect(changelog).toMatch(/- Verification: .* added by the router; \d+ connection\(s\) routed, 2 unrouted; DRC clean/);
    } finally {
      await cleanup();
    }
  }, 600_000);

  it('a route that connects nothing keeps the placed board, and the next attempt hears what is left, not to call auto_route (AC-24.13, AC-24.33)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      verdict.value = 'retry';
      routing.sessions = ['partial.ses'];
      routing.noProgress = true;
      layout.attempts = [place()];
      const res = await run(repo, brief);
      expect(res.completed).not.toContain('layout-draft');
      expect(routing.routeCalls).toBe(1);
      const board = await readFile(path.join(repo, PCB), 'utf8');
      expect(copperCount(board)).toBe(0);
      expect(await head(repo, PCB)).toBe(board);
      const fromRoute = layout.calls[1]!.stagePrompt.split('From the route step: ')[1]!;
      expect(fromRoute).toMatch(/^the router \(fake fake-1\) made no progress \(2 connection\(s\) unrouted before and after\), so the placed board is unchanged\. Move parts to open a path for these, then finish again:\n- [\s\S]*^- SIG_IN: J1\.3 to R1\.1$/m);
      expect(fromRoute).not.toContain('auto_route');
    } finally {
      await cleanup();
    }
  }, 600_000);

  it('a CHANGELOG entry that cannot be written keeps the route out of the commit and restores the placed board (Codex, #545)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      verdict.value = 'retry';
      // a directory where the CHANGELOG should be: appending to it fails
      const blocked: Attempt = async (o) => {
        const r = await place()(o);
        await mkdir(path.join(o.repoRoot, 'docs', 'CHANGELOG.md'), { recursive: true });
        return r;
      };
      layout.attempts = [blocked, blocked, blocked];
      await run(repo, brief);
      const board = await readFile(path.join(repo, PCB), 'utf8');
      expect(copperCount(board)).toBe(0);
      expect(await head(repo, PCB)).toBe(board);
      expect(layout.calls[1]!.stagePrompt).toContain('From the route step: the routed board was not committed, and the placed board is restored: its CHANGELOG entry could not be written');
    } finally {
      await cleanup();
    }
  }, 600_000);

  it('a label without the unrouted count does not complete the stage (AC-24.15, review #545 finding 8)', async () => {
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      routing.available = false;
      layout.attempts = [place('Grid placement. Router unavailable.')];
      const res = await run(repo, brief);
      expect(res.completed).not.toContain('layout-draft');
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('without a router, a labelled draft completes unrouted (AC-24.15)', async () => {
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      routing.available = false;
      layout.attempts = [place('Grid placement. Router unavailable: no Java runtime, install Java 21 or later; {unrouted} connections unrouted.')];
      const res = await run(repo, brief);
      expect(res.completed).toContain('layout-draft');
      expect(routing.routeCalls).toBe(0);
      expect(copperCount(await readFile(path.join(repo, PCB), 'utf8'))).toBe(0);
      expect(layout.calls[0]!.stagePrompt).toContain('No router can run here, so the board stays unrouted for this draft.');
      // a call to auto_route hears the same, not that the pipeline will route it (AC-24.33)
      expect(layout.calls[0]!.withheldTools!.auto_route).toContain('no router can run on this machine, so the board stays unrouted');
      expect(layout.calls[0]!.withheldTools!.auto_route).not.toContain('the pipeline routes');
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('a constraint registry that will not parse keeps the router from running (review #545, finding 5)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      verdict.value = 'retry';
      await writeFile(path.join(repo, '.copperhead', 'constraints.json'), '{\n<<<<<<< HEAD\n}', 'utf8');
      layout.attempts = [place()];
      await run(repo, brief);
      expect(routing.routeCalls).toBe(0);
      expect(layout.calls[1]!.stagePrompt!).toMatch(/the router did not run: \.copperhead[\\/]constraints\.json could not be read/);
    } finally {
      await cleanup();
    }
  }, 300_000);

  it('an unmet width budget keeps the router from running and names the constraint (AC-24.17)', async (ctx) => {
    if (!routing.python) return ctx.skip();
    const { repo, brief, cleanup } = await projectAtLayoutDraft();
    try {
      verdict.value = 'retry';
      await saveConstraint(repo, 'trace.min_width_power_mm', { min: 0.5, kind: 'track-width', nets: ['VCC', 'GND'], source: 'docs/SPEC.md', affects: [] });
      layout.attempts = [place()];
      await run(repo, brief);
      expect(routing.routeCalls).toBe(0);
      const second = layout.calls[1]!.stagePrompt!;
      expect(second).toContain("the router did not run: the project's net classes do not meet the layout constraints");
      expect(second).toContain('trace.min_width_power_mm: net VCC is in net class Default, whose track width is 0.25 mm; it must be at least 0.5 mm');
    } finally {
      await cleanup();
    }
  }, 300_000);
});
