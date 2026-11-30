import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { runErc } from '../src/kicad/cli.js';
import { listSymbols } from '../src/kicad/sexp.js';

const expectedStages = ['spec-seed', 'architecture', 'part-selection', 'schematic', 'layout-draft', 'outputs', 'firmware', 'devplan'];
const project = fileURLToPath(new URL('../', import.meta.url));
const runTimeout = 90 * 60 * 1000;

// Opt in after building and configuring KiCad, OpenSpec, and a real provider.
// The sandbox and logs are retained so a stalled run can be inspected.
it.runIf(process.env.COPPERHEAD_TEST_CREATE_E2E === '1')('commits each create stage on the medium ESP32 soil sensor with real verification', async () => {
  const resume = process.env.COPPERHEAD_TEST_CREATE_E2E_RESUME;
  const repo = resume ? path.resolve(resume) : await mkdtemp(path.join(tmpdir(), 'copperhead-create-live-'));
  const git = (args: string[]) => execa('git', args, { cwd: repo });
  if (!resume) {
    await git(['init', '-q']);
    await git(['config', 'user.name', 'Copperhead integration test']);
    await git(['config', 'user.email', 'integration@copperhead.local']);
    await git(['config', 'core.autocrlf', 'false']);
    await mkdir(path.join(repo, '.copperhead'));
    await writeFile(path.join(repo, '.copperhead', 'config.json'), '{"docs":"docs/","maxTurns":100,"maxRepairCycles":5}\n', 'utf8');
    await writeFile(path.join(repo, '.gitignore'), '.copperhead/runs/\n', 'utf8');
    await git(['add', '.gitignore', '.copperhead/config.json']);
    await git(['commit', '-qm', 'Initialize create sandbox']);
  }
  const initialCommit = (await git(['rev-list', '--max-parents=0', 'HEAD'])).stdout;
  const initialSubject = (await git(['show', '-s', '--format=%s', initialCommit])).stdout;
  expect(initialSubject, 'Resume must use a sandbox created by this test').toBe('Initialize create sandbox');

  const logPath = resume ? `${repo}-resume-${Date.now()}.log` : `${repo}.log`;
  console.log(`Create sandbox: ${repo}\nCLI log: ${logPath}`);
  const model = process.env.COPPERHEAD_TEST_CREATE_E2E_MODEL ?? 'codex';
  const run = await execa(process.execPath, [
    'dist/cli.js', '--repo', repo, 'create', '--brief', 'examples/medium/esp32-soil-sensor.md', '--model', model,
  ], { cwd: project, timeout: runTimeout, reject: false, all: true });
  await writeFile(logPath, `${run.all ?? ''}\nEXIT=${run.exitCode ?? 'none'}\n`, 'utf8');
  expect(run.timedOut, `Create timed out after 90 minutes; see ${logPath}`).toBe(false);
  expect(run.exitCode, `Create failed; see ${logPath}`).toBe(0);

  const runs = path.join(repo, '.copperhead', 'runs');
  const report = JSON.parse(await readFile(path.join(runs, 'report.json'), 'utf8')) as {
    ran: number;
    resumed: number;
    stages: { name: string }[];
  };
  expect(report.stages.map(({ name }) => name)).toEqual(expectedStages);
  expect(report.ran + report.resumed).toBe(expectedStages.length);
  if (!resume) expect(report.resumed).toBe(0);

  const history = (await git(['rev-list', '--reverse', `${initialCommit}..HEAD`])).stdout.split('\n');
  const stageCommits = new Map<string, string>();
  const entries = await readdir(runs, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const transcript = await readFile(path.join(runs, entry.name, 'transcript.jsonl'), 'utf8');
    const events = transcript.trim().split('\n').map((line) => JSON.parse(line) as {
      type: string;
      data: { stage?: { name: string }; commit?: string };
    });
    const stage = events.find(({ type }) => type === 'run-start')?.data.stage?.name;
    const commit = events.find(({ type }) => type === 'run-committed')?.data.commit;
    if (stage && commit) stageCommits.set(stage, commit);
  }
  const stagePositions = expectedStages.map((stage) => {
    const index = history.indexOf(stageCommits.get(stage) ?? '');
    expect(index, `No Git commit found for ${stage}`).toBeGreaterThanOrEqual(0);
    return index;
  });
  expect(stagePositions).toEqual([...new Set(stagePositions)].sort((a, b) => a - b));

  const config = await loadConfig(repo);
  expect(config.schematic, 'Create produced no configured schematic').toBeTruthy();
  const schematic = path.join(repo, config.schematic!);
  expect((await listSymbols(schematic)).length, 'ERC cannot pass an empty schematic').toBeGreaterThan(0);
  expect((await runErc(schematic)).ok).toBe(true);
  const devplanPath = path.posix.join(config.docs, 'DEVPLAN.md');
  const devplanCommit = stageCommits.get('devplan')!;
  const changed = await git(['diff-tree', '--no-commit-id', '--name-only', '-r', devplanCommit, '--', devplanPath]);
  expect(changed.stdout).toBe(devplanPath);
  const devplan = (await git(['show', `${devplanCommit}:${devplanPath}`])).stdout;
  expect(devplan.trim()).not.toBe('');
}, runTimeout + 60_000);
