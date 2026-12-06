import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { loadConfig, resolveModel } from '../src/config.js';
import { loadEnvFile } from '../src/util/env.js';
import {
  evaluateTraps,
  formatBenchmarkMarkdown,
  listRunDirs,
  readRunArtifacts,
  sanitizeBenchmarkSummary,
  snapshotSchematics,
  type BenchmarkSummary,
  type RunArtifactBundle,
  type TrapsManifest,
} from './telegraph-lib.js';

interface CliOptions {
  model?: string;
  brief: string;
  traps: string;
  outDir: string;
  evalDir?: string;
  keep: boolean;
  json: boolean;
}

function parseCliArgs(argv: string[], repoRoot: string): CliOptions {
  const opts: CliOptions = {
    brief: path.join(repoRoot, 'benchmarks', 'telegraph', 'brief.md'),
    traps: path.join(repoRoot, 'benchmarks', 'telegraph', 'traps.json'),
    outDir: path.join(repoRoot, 'benchmarks', 'telegraph', 'results'),
    keep: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--keep') {
      opts.keep = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--model' && argv[i + 1]) {
      opts.model = argv[++i]!;
    } else if (arg === '--brief' && argv[i + 1]) {
      opts.brief = path.resolve(argv[++i]!);
    } else if (arg === '--traps' && argv[i + 1]) {
      opts.traps = path.resolve(argv[++i]!);
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]!);
    } else if (arg === '--eval-dir' && argv[i + 1]) {
      opts.evalDir = path.resolve(argv[++i]!);
    }
  }

  return opts;
}

async function initScratchRepo(scratchDir: string): Promise<void> {
  await execa('git', ['init', '-q'], { cwd: scratchDir });
  await execa('git', ['config', 'user.name', 'copperhead benchmark'], { cwd: scratchDir });
  await execa('git', ['config', 'user.email', 'benchmark@copperhead.local'], { cwd: scratchDir });
  await writeFile(path.join(scratchDir, '.gitignore'), '.env\n.copperhead/runs/\n.copperhead/cache/\n', 'utf8');
  await mkdir(path.join(scratchDir, '.copperhead'), { recursive: true });
  await writeFile(
    path.join(scratchDir, '.copperhead', 'config.json'),
    JSON.stringify({ docs: 'docs/', maxTurns: 100, maxRepairCycles: 5 }, null, 2) + '\n',
    'utf8',
  );
  await execa('git', ['add', '-A'], { cwd: scratchDir });
  await execa('git', ['commit', '-q', '-m', 'benchmark: initialize scratch repo'], { cwd: scratchDir });
}

async function runCopperheadCli(
  repoRoot: string,
  targetRepo: string,
  args: string[],
  streamOutput: boolean,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const distCli = path.join(repoRoot, 'dist', 'cli.js');
  const command = existsSync(distCli) ? process.execPath : 'npx';
  const fullArgs = existsSync(distCli)
    ? [distCli, '--repo', targetRepo, ...args]
    : ['tsx', path.join(repoRoot, 'src', 'cli.ts'), '--repo', targetRepo, ...args];

  const res = await execa(command, fullArgs, {
    cwd: repoRoot,
    reject: false,
    stdio: streamOutput ? 'inherit' : 'pipe',
  });
  return {
    exitCode: res.exitCode ?? 1,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
  };
}

async function main(): Promise<void> {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  loadEnvFile(repoRoot);

  const opts = parseCliArgs(process.argv.slice(2), repoRoot);
  const manifest = JSON.parse(await readFile(opts.traps, 'utf8')) as TrapsManifest;

  let scratchDir = opts.evalDir;
  let ownsScratch = false;
  let createOk = true;
  let resolvedModelName = opts.model ?? 'eval-only';
  let createRunDirs: string[] = [];
  const probeArtifacts: Record<string, RunArtifactBundle> = {};
  const preProbeSchematics: Record<string, Record<string, string>> = {};

  if (!scratchDir) {
    const config = await loadConfig(repoRoot);
    const { model } = resolveModel(opts.model, config);
    resolvedModelName = model;

    scratchDir = await mkdtemp(path.join(tmpdir(), 'copperhead-telegraph-'));
    ownsScratch = true;
    console.log(`[benchmark:telegraph] scratch repo: ${scratchDir}`);
    console.log(`[benchmark:telegraph] brief: ${path.relative(repoRoot, opts.brief)}`);
    console.log(`[benchmark:telegraph] model: ${model}`);

    await initScratchRepo(scratchDir);

    const beforeCreate = new Set(await listRunDirs(scratchDir));
    const createRes = await runCopperheadCli(
      repoRoot,
      scratchDir,
      ['create', '--brief', opts.brief, '--model', model],
      !opts.json,
    );
    createOk = createRes.exitCode === 0;
    const afterCreate = await listRunDirs(scratchDir);
    createRunDirs = afterCreate.filter((d) => !beforeCreate.has(d));

    for (const trap of manifest.traps) {
      if (!trap.probe) continue;
      preProbeSchematics[trap.id] = await snapshotSchematics(scratchDir);
      const beforeProbe = new Set(await listRunDirs(scratchDir));
      const probeArgs = [
        trap.probe.command,
        trap.probe.request,
        '--model',
        model,
        ...(trap.probe.maxTurns ? ['--max-turns', String(trap.probe.maxTurns)] : []),
      ];
      await runCopperheadCli(repoRoot, scratchDir, probeArgs, !opts.json);
      const afterProbe = await listRunDirs(scratchDir);
      const probeDirs = afterProbe.filter((d) => !beforeProbe.has(d));
      probeArtifacts[trap.id] = await readRunArtifacts(scratchDir, probeDirs);
    }
  } else {
    createRunDirs = await listRunDirs(scratchDir);
  }

  try {
    const createArtifacts = await readRunArtifacts(scratchDir, createRunDirs);
    const traps = await evaluateTraps(manifest, {
      repoDir: scratchDir,
      createArtifacts,
      probeArtifacts,
      preProbeSchematics,
      runCommand: (args) => runCopperheadCli(repoRoot, scratchDir!, args, false),
    });

    const trapsPassed = traps.filter((t) => t.passed).length;
    const trapsFailed = traps.length - trapsPassed;
    const rawSummary: BenchmarkSummary = {
      schemaVersion: 1,
      benchmark: manifest.name,
      timestamp: new Date().toISOString(),
      model: resolvedModelName,
      createOk,
      passed: createOk && trapsFailed === 0,
      trapsTotal: traps.length,
      trapsPassed,
      trapsFailed,
      traps,
    };

    const summary = sanitizeBenchmarkSummary(rawSummary);
    const markdown = formatBenchmarkMarkdown(summary);

    await mkdir(opts.outDir, { recursive: true });
    await writeFile(path.join(opts.outDir, 'latest.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    await writeFile(path.join(opts.outDir, 'latest.md'), markdown, 'utf8');

    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('\n[benchmark:telegraph] trap results:');
      for (const trap of traps) {
        console.log(`  ${trap.passed ? 'PASS' : 'FAIL'}  ${trap.id} (${trap.category})`);
        for (const d of trap.details) console.log(`        ${d}`);
      }
      console.log(
        `\n[benchmark:telegraph] ${summary.passed ? 'PASSED' : 'FAILED'}: ${trapsPassed}/${traps.length} traps passed`,
      );
    }

    process.exit(summary.passed ? 0 : 1);
  } finally {
    if (ownsScratch && scratchDir && !opts.keep) {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }
}

main().catch((err: unknown) => {
  console.error((err as Error).message);
  process.exit(1);
});
