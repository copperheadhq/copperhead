#!/usr/bin/env node
import { Command } from 'commander';
import { setMaxListeners } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { loadConfig, resolveModel, type ModelSource } from './config.js';
import { pickModel } from './util/select.js';
import { runInit, InitError } from './memory/scaffold.js';
import { runCheck } from './commands/check.js';
import { runDoctor, formatDoctor } from './commands/doctor.js';
import { syncVerify, syncResolve, formatSyncReport } from './commands/sync.js';
import { runCreate } from './commands/create.js';
import { runDemo, demoTourText } from './commands/demo.js';
import { runRepl } from './commands/repl.js';
import {
  runExportBom,
  parseSupplier,
  parseBoards,
  parseSpares,
  ExportError,
} from './commands/export.js';
import { DEFAULT_BOARDS, DEFAULT_SPARES } from './kicad/bom-export.js';
import { runPartsImport, runPartsRender, runPartsCheck, runPartsAccept, PartsError } from './commands/parts.js';
import { SecretRefusedError } from './util/redact.js';
import { formatVerifyReport } from './commands/parts-verify.js';
import { runPartsVerify, VerifyUsageError } from './research/verify.js';
import { selectFinder, type FinderChoice } from './research/web/finders/select.js';
import { RecordFileError } from './research/record.js';
import { manifestSchemaText } from './kicad/parts/schema.js';
import { runAgentLoop, type BudgetExhaustedStats } from './agent/loop.js';
import { Transcript } from './agent/transcript.js';
import { makeRenderer } from './agent/render.js';
import { kicadCliVersion } from './kicad/cli.js';
import { loadEnvFile } from './util/env.js';
import { blockPipeWrites } from './util/pipes.js';
import { budgetExtraTurns, budgetPromptText, parseMaxTurns, repoOf, reviewProviderFactory } from './util/cli-args.js';

// Read .env from the working directory before any command resolves a model or a
// provider. Loaded here rather than per-command so `check` behaves identically,
// though check never reads a key: it stays LLM-free and network-free either way.
// A real environment variable always beats the file.
loadEnvFile(process.cwd());

// Single source of truth for the version. Both src/cli.ts (via tsx) and
// dist/cli.js sit one level below the package root, so the path holds either
// way, and a release can never ship a version string that disagrees with the
// package it was published as.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

const program = new Command();

// Pipe writes block for every command but a long-lived server (see util/pipes.ts),
// decided once the command is known, before its action runs.
program.hook('preAction', (_root, actionCommand) => {
  blockPipeWrites(actionCommand.name());
});

async function confirmTty(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * Attended runs get a decision point instead of a rollback when the turn
 * budget runs out (issue #15). Non-TTY (CI, pipes) keeps fail-and-restore.
 */
function budgetContinuePrompt(): ((stats: BudgetExhaustedStats) => Promise<number>) | undefined {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  return async (stats) =>
    (await confirmTty(budgetPromptText(stats))) ? budgetExtraTurns(stats) : 0;
}

program
  .name('copperhead')
  .description('Cursor for circuit boards: an AI agent for real KiCad repositories')
  .version(version)
  .option('--repo <path>', 'target repository (default: cwd)')
  .option('--json', 'machine-readable output')
  .option('--plain', 'plain log-style output (no interactive status line)');

const rendererOf = () =>
  makeRenderer({ json: Boolean(program.opts().json), plain: Boolean(program.opts().plain) });

program
  .command('repl', { isDefault: true })
  .description('interactive agent shell (default when no command is given)')
  .argument('[request...]', 'optional first change request before the prompt loop')
  .option('--model <model>', 'codex | cursor | gpt-5 | claude | claude-code (or a provider-specific model id)')
  .option('--max-turns <n>', 'turn budget per request')
  .option('--allow-dirty', 'let turns run on a dirty working tree')
  .option('--interactive', 'pause for approval after each proposal validates')
  .action(
    async (
      requestParts: string[],
      opts: { model?: string; maxTurns?: string; allowDirty?: boolean; interactive?: boolean },
    ) => {
      const repo = repoOf(program.opts());
      if (program.opts().json) {
        console.error(
          'copperhead: --json is not supported with the interactive shell. Use `copperhead do "<request>" --json`.',
        );
        process.exit(1);
      }
      try {
        const kicadVer = await kicadCliVersion();
        const config = await loadConfig(repo);
        const renderer = rendererOf();
        let model: string;
        let source: ModelSource;
        try {
          ({ model, source } = resolveModel(opts.model, config));
        } catch (err) {
          // No model anywhere (flag, COPPERHEAD_MODEL, config, .env keys):
          // on a TTY, offer an interactive pick instead of refusing to start.
          if (!process.stdin.isTTY || !process.stdout.isTTY) throw err;
          console.log('No model configured for this session, pick one:');
          const chosen = await pickModel();
          if (!chosen) throw err;
          model = chosen;
          source = 'picker';
        }
        const continuePrompt = budgetContinuePrompt();
        const seed = requestParts.length ? requestParts.join(' ') : undefined;
        const res = await runRepl({
          repoRoot: repo,
          model,
          modelSource: source,
          version,
          kicadCliVersion: kicadVer,
          ...(opts.maxTurns ? { maxTurns: parseMaxTurns(opts.maxTurns) } : {}),
          allowDirty: opts.allowDirty ?? false,
          interactive: opts.interactive ?? false,
          ...(seed ? { seed } : {}),
          confirm: confirmTty,
          ...(continuePrompt ? { onBudgetExhausted: continuePrompt } : {}),
          renderer,
        });
        process.exit(res.ok ? 0 : 1);
      } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
      }
    },
  );

program
  .command('init')
  .description('scaffold docs/ from an existing schematic; idempotent')
  .option('--path <dir>', 'where to look for KiCad files', '.')
  .option('--force', 'overwrite hand-edited generated docs')
  .option('--no-hooks', 'skip git pre-commit hook installation')
  .action(async (opts: { path: string; force?: boolean; hooks: boolean }) => {
    const repo = repoOf(program.opts());
    try {
      await kicadCliVersion();
      const res = await runInit({
        repoRoot: repo,
        searchPath: opts.path,
        force: opts.force ?? false,
        installHooks: opts.hooks,
      });
      if (program.opts().json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const f of res.created) console.log(`created ${f}`);
        for (const f of res.skipped) console.log(`unchanged ${f}`);
        for (const f of res.refused) console.log(`REFUSED (hand-edited; use --force): ${f}`);
      }
      process.exit(res.refused.length ? 1 : 0);
    } catch (err) {
      console.error(err instanceof InitError ? err.message : (err as Error).message);
      process.exit(1);
    }
  });

const checkAction = async (): Promise<void> => {
  const repo = repoOf(program.opts());
  const json = Boolean(program.opts().json);
  try {
    await kicadCliVersion();
    const res = await runCheck(repo, json ? () => {} : (s) => console.log(s));
    if (json) console.log(JSON.stringify(res, null, 2));
    else if (res.boardMissing) console.log('Restore the PCB file or update the "board" path in .copperhead/config.json.');
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
};

program
  .command('check')
  .alias('verify')
  .description('ERC + DRC + doc-drift + spec validation; no LLM calls; CI-safe')
  .action(checkAction);

program
  .command('route')
  .description("route the board's unrouted connections with the configured autorouter; no LLM, no network")
  .option('--write', 'write the routed board when the route made progress and adds no DRC finding')
  .action(async (opts: { write?: boolean }) => {
    const repo = repoOf(program.opts());
    const json = Boolean(program.opts().json);
    try {
      const { runRoute, formatRoute, exitCodeOf } = await import('./commands/route.js');
      const res = await runRoute(repo, { write: Boolean(opts.write) });
      const { routedText: _routed, beforeText: _before, ...shown } = res;
      console.log(json ? JSON.stringify(shown, null, 2) : formatRoute(res));
      process.exit(exitCodeOf(res));
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

program
  .command('explain')
  .description('look up a refdes, net, or pin in the schematic and docs; no LLM, no network')
  .argument('<query>', 'refdes (U1), net (GND), or pin (U1.GPIO14 / R2.1)')
  .action(async (query: string) => {
    const repo = repoOf(program.opts());
    const json = Boolean(program.opts().json);
    try {
      const { runExplain } = await import('./commands/explain.js');
      const { result, text } = await runExplain(repo, query);
      if (json) console.log(JSON.stringify(result, null, 2));
      else process.stdout.write(text.startsWith('\n') ? text.slice(1) : text);
      process.exit(result.ok ? 0 : 1);
    } catch (err) {
      const message = (err as Error).message;
      if (json) console.log(JSON.stringify({ ok: false, error: message, suggestions: [] }, null, 2));
      else console.error(message);
      process.exit(1);
    }
  });

// `draft` and `score` are command groups taking the artifact as a noun
// (`draft schematic` today, `draft pcb` when layout drafting exists), so the
// verb alone never has to guess what it applies to.
const draftGroup = program
  .command('draft')
  .description('deterministically draft an artifact from its declared intent; no LLM, no network');
draftGroup
  .command('schematic')
  .description('draft the schematic from schematic.intent.json')
  .option('--intent <path>', 'repo-relative intent file (default: schematic.intent.json beside the schematic)')
  .action(async (opts: { intent?: string }) => {
    const repo = repoOf(program.opts());
    const json = Boolean(program.opts().json);
    try {
      const { loadConfig } = await import('./config.js');
      const { draftSchematic, defaultIntentPath, formatSchematicDraftReport } = await import('./kicad/draft/draft.js');
      const config = await loadConfig(repo);
      if (!config.schematic) {
        console.error('no schematic configured in .copperhead/config.json');
        process.exit(1);
      }
      const res = await draftSchematic({
        repoRoot: repo,
        schematic: config.schematic,
        intentPath: opts.intent ?? defaultIntentPath(config.schematic),
        docsDir: config.docs,
      });
      if (!res.ok) {
        if (json) console.log(JSON.stringify({ ok: false, findings: res.findings }, null, 2));
        else console.error(res.message);
        process.exit(1);
      }
      if (json) console.log(JSON.stringify({ ok: true, report: res.report }, null, 2));
      else console.log(formatSchematicDraftReport(res.report));
      process.exit(0);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

const scoreGroup = program
  .command('score')
  .description('quantitative quality score for an artifact; advisory exit code; no LLM, no network');
scoreGroup
  .command('schematic')
  .description('legibility and layout score for the schematic')
  .option('--file <path>', 'score this .kicad_sch instead of the configured schematic (any sheet, no repo needed)')
  .action(async (opts: { file?: string }) => {
    const repo = repoOf(program.opts());
    const json = Boolean(program.opts().json);
    try {
      const { loadConfig } = await import('./config.js');
      const { scoreSchematic, formatScore } = await import('./kicad/score.js');
      const path = await import('node:path');
      if (opts.file) {
        const report = await scoreSchematic(path.resolve(opts.file), { docsDir: null });
        console.log(json ? JSON.stringify(report, null, 2) : formatScore(report));
        process.exit(0);
      }
      const config = await loadConfig(repo);
      if (!config.schematic) {
        console.error('no schematic configured in .copperhead/config.json');
        process.exit(1);
      }
      const report = await scoreSchematic(path.join(repo, config.schematic), {
        docsDir: path.join(repo, config.docs),
        ...(config.legibility ? { config: config.legibility } : {}),
      });
      console.log(json ? JSON.stringify(report, null, 2) : formatScore(report));
      process.exit(0); // the exit code never depends on the composite (AC-16.26 family)
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

// RFC 11 Section 14.4: the views of a change to a board. They read files only:
// no LLM, no network, no CAD tool, and they write nothing.
const pcbGroup = program
  .command('pcb')
  .description('PCB layout records and their change views (RFC 11); no LLM, no network');
pcbGroup
  .command('diff <before> <after>')
  .description(
    'what <after> changes relative to <before>: each a layout input, a candidate (after only), a .kicad_pcb, or <rev>:<path>.kicad_pcb',
  )
  .option('--blocks <dir>', 'where the block layouts a candidate places are (default: beside <after>)')
  .option('--project <id>', 'project identifiers are derived under for a board (default: the board file name)')
  .option('--json', 'print the placement diff record (RFC 11 Section 6.11)')
  .action(async (before: string, after: string, opts: { blocks?: string; project?: string; json?: boolean }) => {
    try {
      const { pcbDiff } = await import('./commands/pcb.js');
      const res = await pcbDiff(before, after, {
        ...(opts.blocks && { blocks: opts.blocks }),
        ...(opts.project && { project: opts.project }),
      });
      // What an import could not represent goes to stderr, so --json stays one record.
      for (const note of res.notes) console.error(`note: ${note}`);
      if (opts.json || program.opts().json) console.log(JSON.stringify(res.diff, null, 2));
      else process.stdout.write(res.text);
      process.exit(0);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });
pcbGroup
  .command('textconv <board>')
  .description('print a .kicad_pcb one fact per line, for git diff: set diff.copperhead-pcb.textconv to this command')
  .action(async (board: string) => {
    try {
      const { pcbTextconv } = await import('./commands/pcb.js');
      process.stdout.write(await pcbTextconv(board));
      process.exit(0);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

program
  .command('doctor')
  .description('env preflight: kicad-cli, git, node, and the model provider credential; no LLM, no network')
  .option('--model <model>', 'model to check the provider credential for (default: resolved like a run)')
  .action(async (opts: { model?: string }) => {
    const repo = repoOf(program.opts());
    // Unlike other commands, doctor never gates on kicad-cli being present:
    // runDoctor probes it and reports a failure instead of throwing, so a user
    // with a missing tool still gets the full report.
    const report = await runDoctor({ repoRoot: repo, model: opts.model });
    if (program.opts().json) console.log(JSON.stringify(report, null, 2));
    else {
      const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
      // || not ??: some non-interactive ptys report columns as 0.
      for (const line of formatDoctor(report, process.stdout.columns || 80, color)) console.log(line);
    }
    process.exit(report.ok ? 0 : 1);
  });

program
  .command('do')
  .description('the core loop: propose, edit, verify, propagate, commit')
  .argument('<request>', 'the change request in natural language')
  .option('--model <model>', 'codex | cursor | gpt-5 | claude | claude-code | compat:<id> (or a provider-specific model id)')
  .option('--max-turns <n>', 'turn budget for this run')
  .option('--allow-dirty', 'allow a dirty tree (snapshot via git stash create)')
  .option('--dry-run', 'propose the diff, write nothing')
  .option('--interactive', 'pause for approval after the proposal validates')
  .action(
    async (
      request: string,
      opts: { model?: string; maxTurns?: string; allowDirty?: boolean; dryRun?: boolean; interactive?: boolean },
    ) => {
      const repo = repoOf(program.opts());
      try {
        const kicadVer = await kicadCliVersion();
        const config = await loadConfig(repo);
        const { model, source } = resolveModel(opts.model, config);
        const continuePrompt = budgetContinuePrompt();
        const res = await runAgentLoop({
          repoRoot: repo,
          request,
          model,
          ...(opts.maxTurns ? { maxTurns: parseMaxTurns(opts.maxTurns) } : {}),
          allowDirty: opts.allowDirty ?? false,
          dryRun: opts.dryRun ?? false,
          interactive: opts.interactive ?? false,
          confirm: confirmTty,
          ...(continuePrompt ? { onBudgetExhausted: continuePrompt } : {}),
          renderer: rendererOf(),
          meta: { command: 'do', modelSource: source, version, kicadCliVersion: kicadVer },
        });
        if (program.opts().json) console.log(JSON.stringify(res, null, 2));
        process.exit(res.outcome === 'failure' ? 1 : 0);
      } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
      }
    },
  );

const skillCmd = program.command('skill').description('run a registered skill (nested tool loop; no git commit)');

skillCmd
  .command('list')
  .description('list registered skills (LLM-free, network-free)')
  .action(async () => {
    const repo = repoOf(program.opts());
    try {
      const { listSkills } = await import('./commands/skill.js');
      const skills = await listSkills(repo);
      if (program.opts().json) console.log(JSON.stringify(skills, null, 2));
      else {
        for (const s of skills) {
          console.log(`${s.available ? '·' : '×'} ${s.name.replaceAll('_', '-')}  ${s.description.split('\n')[0]}`);
        }
      }
      process.exit(0);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

skillCmd
  .command('run')
  .description('run a skill by name (generate-report)')
  .argument('<name>', 'skill name (kebab or underscore)')
  .option('--model <model>', 'codex | cursor | gpt-5 | claude | claude-code | compat:<id>')
  .option('--scope <scope>', 'generate-report scope: power | all', 'all')
  .action(async (name: string, opts: { model?: string; scope?: string }) => {
    const repo = repoOf(program.opts());
    const json = Boolean(program.opts().json);
    // `process.exit` skips pending finally blocks, so the provider close has to
    // finish before the exit call — hence the code is carried out, not exited on.
    let code = 1;
    try {
      const { runSkillCli, providerForSkillRun } = await import('./commands/skill.js');
      const { provider } = await providerForSkillRun(repo, opts.model);
      const res = await runSkillCli({
        repoRoot: repo,
        name,
        args: { scope: opts.scope === 'power' ? 'power' : 'all' },
        provider,
        json,
      });
      console.log(res.text);
      code = res.code;
    } catch (err) {
      console.error((err as Error).message);
      code = 1;
    }
    process.exit(code);
  });

program
  .command('sync')
  .description('verify the whole design state for inconsistencies and resolve drift')
  .option('--model <model>', 'model for the resolve phase')
  .option('--dry-run', 'print the inconsistency report, write nothing')
  .action(async (opts: { model?: string; dryRun?: boolean }) => {
    const repo = repoOf(program.opts());
    try {
      const kicadVer = await kicadCliVersion();
      const report = await syncVerify(repo);
      const json = Boolean(program.opts().json);
      if (json) console.log(JSON.stringify(report, null, 2));
      else console.log(formatSyncReport(report));
      if (opts.dryRun) {
        process.exit(report.violations.length ? 2 : 0);
      }
      if (report.violations.length) {
        // requirement violations are never auto-resolved (AC-7.3)
        process.exit(2);
      }
      if (!report.resolvable.length) {
        process.exit(0);
      }
      const config = await loadConfig(repo);
      const { model, source } = resolveModel(opts.model, config);
      const res = await syncResolve(repo, report, model, json ? () => {} : (s) => console.log(s), {
        renderer: rendererOf(),
        meta: { command: 'sync', modelSource: source, version, kicadCliVersion: kicadVer },
      });
      process.exit(res.ok ? 0 : 1);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

program
  .command('review')
  .description('EXPERIMENTAL: grounded design review: a deterministic sweep, model passes that propose, verifiers that decide (RFC 17)')
  .argument('[design]', 'the design directory (default: --repo or cwd); never written')
  .option('--out <dir>', 'a new directory, outside the design, for the review record')
  .option('--source <path...>', 'retained sources a citation may name: datasheet text, documents, firmware (repeatable; directories are walked)')
  .option('--fab <path...>', 'fabrication outputs to review with the design: Gerber and drill directories or zips, BOM and placement files')
  .option('--fab-profile <path>', 'a manufacturer capability profile for fab-rules')
  .option('--model <model>', 'claude-code | claude | codex | gpt-5 (or a provider-specific model id)')
  .option('--domains <list>', 'comma-separated domains: P power, M MCU, S storage/IO, F firmware, L physical, R routing, G fabrication outputs, B BOM', 'P,M,S,F,L,R,G,B')
  .option('--max-turns <n>', 'turn budget per domain pass', '40')
  .option('--max-minutes <n>', 'wall-clock budget per domain pass', '45')
  .option('--parallel <n>', 'domain passes run at once', '3')
  .option('--label <text>', 'the design name shown in the report')
  .option('--sweep <dir>', 'reuse a copperhead-tools review record instead of running the sweep')
  .option('--tools <path>', 'copperhead-tools cli.js or executable (default: COPPERHEAD_TOOLS, then PATH)')
  .option('--replay <dir>', 're-verify a recorded review with no model and compare its report byte for byte; run it from the directory the review ran in')
  .option('--resume', 'continue the record in --out that a killed run left: keep its sweep, bundle and ended passes')
  .addHelpText(
    'after',
    '\nExit codes: 0 every pass ended and the report was written; 2 the report was written but a pass failed\n' +
      '(rerun it with --resume); 1 an error, or a replay that differs; 130 or 143 cancelled by SIGINT or SIGTERM.',
  )
  .action(
    async (
      designArg: string | undefined,
      opts: { out?: string; source?: string[]; fab?: string[]; fabProfile?: string; model?: string; domains: string; maxTurns: string; maxMinutes: string; parallel: string; label?: string; sweep?: string; tools?: string; replay?: string; resume?: boolean },
    ) => {
      const json = Boolean(program.opts().json);
      const log = (line: string) => console.error(line);
      // Cancelling stops the passes and the copperhead-tools processes, keeps every sample saved so
      // far (a later --resume reruns the interrupted passes), and exits 128 + the signal number.
      const cancel = new AbortController();
      // Every pass and copperhead-tools process listens on it; --parallel 8 passes more than the default ten.
      setMaxListeners(0, cancel.signal);
      let cancelCode = 0;
      const onSignal = (sig: NodeJS.Signals) => {
        if (cancelCode) process.exit(cancelCode);
        cancelCode = sig === 'SIGINT' ? 130 : 143;
        console.error(`review: ${sig}: cancelling`);
        cancel.abort();
        setTimeout(() => process.exit(cancelCode), 10_000).unref();
      };
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      try {
        const { runReview, replayReview } = await import('./review/run.js');
        if (opts.replay) {
          const r = await replayReview(opts.replay, { ...(opts.tools ? { tools: opts.tools } : {}), log, signal: cancel.signal });
          if (cancelCode) throw new Error('cancelled');
          if (json) console.log(JSON.stringify(r, null, 2));
          else console.log(r.identical ? `replay identical: ${r.replayReport}` : `replay DIFFERS: compare ${r.report} with ${r.replayReport} (a replay runs from the directory the review ran in)`);
          process.exit(r.identical ? 0 : 1);
        }
        if (!opts.out) throw new Error('--out is required (a new directory for the review record)');
        const design = designArg ?? repoOf(program.opts());
        const config = await loadConfig(design);
        const { model } = resolveModel(opts.model, config);
        const { makeProvider } = await import('./agent/loop.js');
        const res = await runReview({
          design,
          out: opts.out,
          sources: opts.source ?? [],
          model,
          domains: opts.domains.split(',').map((d) => d.trim().toUpperCase()).filter(Boolean),
          maxTurns: Number(opts.maxTurns),
          maxMinutes: Number(opts.maxMinutes),
          parallel: Number(opts.parallel),
          ...(opts.label ? { label: opts.label } : {}),
          ...(opts.sweep ? { sweep: opts.sweep } : {}),
          ...(opts.fab ? { fab: opts.fab } : {}),
          ...(opts.fabProfile ? { fabProfile: opts.fabProfile } : {}),
          ...(opts.resume ? { resume: true } : {}),
          ...(opts.tools ? { tools: opts.tools } : {}),
          makeProvider: reviewProviderFactory(config, makeProvider),
          log,
          signal: cancel.signal,
        });
        if (cancelCode) throw new Error('cancelled');
        if (json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`report: ${res.report}`);
          console.log(`verification: ${JSON.stringify(res.summary)}`);
          for (const p of res.passes) console.log(`  ${p.domain}: ${p.outcome}, ${p.turns} turns, ${p.proposals} proposals, ${p.seconds} s${p.error ? ` (${p.error})` : ''}`);
        }
        const failed = res.passes.filter((p) => p.outcome === 'failed').map((p) => p.domain);
        if (failed.length) console.error(`review: ${failed.length} pass(es) failed (${failed.join(', ')}); the report covers the rest. Rerun them with --resume.`);
        process.exit(failed.length ? 2 : 0);
      } catch (err) {
        console.error((err as Error).message);
        process.exit(cancelCode || 1);
      }
    },
  );

program
  .command('mcp')
  .description('EXPERIMENTAL: serve the gated pipeline to MCP hosts over stdio (unstable surface)')
  // `--repo` is also a global flag, but a host config reads as
  // `args: ["mcp", "--repo", "/path"]`, so the command accepts it locally too.
  .option('--repo <path>', 'target repository (default: cwd)')
  .action(async (opts: { repo?: string }) => {
    const repo = repoOf(opts.repo ? { repo: opts.repo } : program.opts());
    try {
      // Imported lazily, like `skill`: the MCP SDK and zod are a ~150ms load
      // that every other command — including the pre-commit `check` — would
      // otherwise pay, and a resolution failure here would take down the whole
      // CLI rather than just this command.
      const { startMcpServer } = await import('./mcp/server.js');
      // Never returns until the host closes stdio. Nothing is printed to
      // stdout here or anywhere downstream: it carries JSON-RPC alone.
      await startMcpServer({ repoRoot: repo });
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

program
  .command('demo')
  .description('tour of what copperhead does, or run the USB-C breakout create pipeline')
  .option('--model <model>', 'codex | cursor | gpt-5 | claude | claude-code (or a provider-specific model id)')
  .option('--interactive', 're-enable the human gates (spec approval, pre-export)')
  .option('--dir <path>', 'demo repo directory (default: demo-runs/usb-c-breakout)')
  .option('--tour', 'print the overview only; do not run the pipeline')
  .action(async (opts: { model?: string; interactive?: boolean; dir?: string; tour?: boolean }) => {
    if (opts.tour) {
      const { setColorEnabled } = await import('./agent/theme.js');
      if (program.opts().json) {
        // --json is a contract, not a suggestion: a script that passes it
        // unconditionally must never get prose back. Plain lines, no SGR.
        setColorEnabled(false);
        console.log(JSON.stringify({ tour: demoTourText().split('\n') }, null, 2));
        process.exit(0);
      }
      // Color on for attended TTY tours even without a renderer.
      setColorEnabled(Boolean(process.stdout.isTTY) && !program.opts().plain && !process.env.NO_COLOR);
      console.log(demoTourText());
      process.exit(0);
    }
    try {
      const kicadVer = await kicadCliVersion();
      // Resolve model from the caller's cwd config / env / flag; the demo repo
      // is scaffolded next and typically has no model of its own yet.
      const config = await loadConfig(repoOf(program.opts()));
      const { model, source } = resolveModel(opts.model, config);
      const continuePrompt = budgetContinuePrompt();
      const res = await runDemo({
        model,
        modelSource: source,
        version,
        kicadCliVersion: kicadVer,
        interactive: opts.interactive ?? false,
        ...(opts.dir ? { demoDir: opts.dir } : {}),
        ...(continuePrompt ? { onBudgetExhausted: continuePrompt } : {}),
        log: (s) => console.log(s),
        renderer: rendererOf(),
      });
      process.exit(res.ok ? 0 : 1);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

program
  .command('create')
  .description(
    'Mode A: full pipeline from a product brief to the output package. Stops for a decision on a verified constraint conflict or a footprint that is not installed; re-run to resume at that stage',
  )
  .requiredOption('--brief <file>', 'product brief (markdown)')
  .option('--model <model>', 'codex | cursor | gpt-5 | claude | claude-code | compat:<id> (or a provider-specific model id)')
  .option('--interactive', 're-enable the human gates (spec approval, pre-export)')
  .action(async (opts: { brief: string; model?: string; interactive?: boolean }) => {
    const repo = repoOf(program.opts());
    try {
      const kicadVer = await kicadCliVersion();
      const config = await loadConfig(repo);
      const { model, source } = resolveModel(opts.model, config);
      const continuePrompt = budgetContinuePrompt();
      const res = await runCreate({
        repoRoot: repo,
        briefPath: opts.brief,
        model,
        interactive: opts.interactive ?? false,
        ...(continuePrompt ? { onBudgetExhausted: continuePrompt } : {}),
        log: (s) => console.log(s),
        renderer: rendererOf(),
        meta: { command: 'create', modelSource: source, version, kicadCliVersion: kicadVer },
      });
      process.exit(res.ok ? 0 : 1);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  });

const exportCmd = program
  .command('export')
  .description('emit supplier-ready files from repo state (deterministic; no LLM, no network)');

exportCmd
  .command('bom')
  .description('write a supplier-format BOM (jlcpcb | digikey | mouser) from docs/parts.intent.json (or docs/BOM.md in a repo without one)')
  .requiredOption('--supplier <name>', 'jlcpcb | digikey | mouser')
  .option('--boards <n>', 'number of boards to order', String(DEFAULT_BOARDS))
  .option('--spares <percent>', 'spare parts percentage', String(DEFAULT_SPARES))
  .option('--include-unverified', 'include UNVERIFIED rows that carry an MPN (never MPN-less rows)')
  .option('--allow-incomplete', 'export a version 2 manifest with required fields missing, as warnings (never with wrong data)')
  .action(async (opts: { supplier: string; boards: string; spares: string; includeUnverified?: boolean; allowIncomplete?: boolean }) => {
    const repo = repoOf(program.opts());
    const json = Boolean(program.opts().json);
    try {
      const supplier = parseSupplier(opts.supplier);
      const boards = parseBoards(opts.boards);
      const spares = parseSpares(opts.spares);
      const res = await runExportBom({
        repoRoot: repo,
        supplier,
        boards,
        spares,
        includeUnverified: opts.includeUnverified ?? false,
        allowIncomplete: opts.allowIncomplete ?? false,
      });
      // Warnings go to stderr so a `> file` redirect of stdout stays clean and
      // the excluded-rows report is still seen.
      for (const w of res.warnings) console.error(w);
      if (json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`wrote ${res.outPath} (${res.included.length} part(s), ${res.excluded.length} excluded)`);
      }
      process.exit(0);
    } catch (err) {
      // ExportError carries an actionable message (bad flag, missing BOM, drift);
      // anything else is unexpected. Both exit non-zero with no stack trace.
      console.error(err instanceof ExportError ? err.message : (err as Error).message);
      process.exit(1);
    }
  });

const partsCmd = program
  .command('parts')
  .description('the parts manifest (docs/parts.intent.json): import it from BOM.md, render BOM.md from it, check it, print its JSON Schema (deterministic; no LLM, no network), verify parts against the web (`parts verify`, the only networked parts command), and accept a known source error (`parts accept`)');

/** Print a parts command's failure and exit 1: PartsError is actionable, anything else unexpected. */
const partsFailed = (err: unknown): never => {
  console.error(err instanceof PartsError ? err.message : (err as Error).message);
  process.exit(1);
};

partsCmd
  .command('import')
  .description('create docs/parts.intent.json (version 2) from docs/BOM.md, or upgrade a version 1 manifest, then render BOM.md from it')
  .option('--force', 'rebuild an existing version 2 or unreadable manifest from BOM.md (discards fields BOM.md does not show)')
  .option('--dry-run', 'print what would be written; write nothing')
  .action(async (opts: { force?: boolean; dryRun?: boolean }) => {
    const repo = repoOf(program.opts());
    try {
      const res = await runPartsImport({ repoRoot: repo, force: opts.force ?? false, dryRun: opts.dryRun ?? false });
      if (program.opts().json) {
        console.log(JSON.stringify({ ...res, json: undefined, manifest: JSON.parse(res.json) }, null, 2));
        process.exit(0);
      }
      if (opts.dryRun) process.stdout.write(res.json);
      const from = res.source === 'bom-md' ? res.bomPath : `the version 1 ${res.manifestPath}`;
      console.log(`${res.written ? 'wrote' : 'would write'} ${res.manifestPath} (version 2, ${res.parts} part(s)) from ${from}${res.written ? ` and re-rendered ${res.bomPath}` : ''}`);
      for (const b of res.backups) console.log(`  previous file kept at ${b}`);
      if (res.notes.length) {
        console.log(`${res.notes.length} thing(s) the import could not fill in:`);
        for (const n of res.notes) console.log(`  - ${n}`);
      }
      if (res.errors.length) {
        console.log(`${res.errors.length} part data error(s) to fix before ordering:`);
        for (const e of res.errors) console.log(`  - ${e.detail}`);
      }
      if (res.draftFindings.length) console.log(`${res.draftFindings.length} thing(s) draft_bom would ask for before a schematic is drafted from this manifest:\n${res.draftFindings.map((d) => `  - ${d}`).join('\n')}`);
      if (res.gaps.length) console.log(`${res.gaps.length} required field(s) still missing; \`copperhead parts check\` lists them (the export refuses until they are filled, or --allow-incomplete)`);
      process.exit(0);
    } catch (err) {
      partsFailed(err);
    }
  });

partsCmd
  .command('render')
  .description('re-render docs/BOM.md from docs/parts.intent.json (run after editing the manifest)')
  .action(async () => {
    const repo = repoOf(program.opts());
    try {
      const res = await runPartsRender(repo);
      if (program.opts().json) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(res.changed ? `rendered ${res.bomPath}` : `${res.bomPath} is already the render; unchanged`);
        for (const b of res.backups) console.log(`  previous file kept at ${b}`);
      }
      process.exit(0);
    } catch (err) {
      partsFailed(err);
    }
  });

partsCmd
  .command('check')
  .description('judge the manifest as the supplier export does: exit 1 on wrong or missing part data')
  .action(async () => {
    const repo = repoOf(program.opts());
    try {
      const res = await runPartsCheck(repo);
      if (program.opts().json) {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      }
      if (res.state === 'absent') console.log(`no ${res.manifestPath}; run \`copperhead parts import\` to create it from BOM.md`);
      else if (res.state === 'invalid') {
        console.log(`${res.manifestPath} is not a valid parts manifest:`);
        for (const f of res.shapeFindings) console.log(`  - ${f.detail}`);
      } else {
        if (res.version! < 2) console.log(`${res.manifestPath} is version 1: it carries no structured part data to check; \`copperhead parts import\` upgrades it`);
        if (res.errors.length) {
          console.log(`${res.errors.length} part data error(s) (block the export):`);
          for (const e of res.errors) console.log(`  - ${e.detail}`);
        }
        if (res.gaps.length) {
          console.log(`${res.gaps.length} required field(s) missing (block the export unless --allow-incomplete):`);
          for (const g of res.gaps) console.log(`  - ${g.detail}`);
        }
        if (res.warnings.length) {
          console.log(`${res.warnings.length} thing(s) to check (block nothing):`);
          for (const w of res.warnings) console.log(`  - ${w.detail}`);
        }
        if (res.ok) console.log(`${res.manifestPath}: ${res.parts.length} part(s), complete`);
      }
      process.exit(res.ok ? 0 : 1);
    } catch (err) {
      partsFailed(err);
    }
  });

/** The finder session of the configured model, or why there is none. An unreadable config is left for the command to report. */
async function configuredFinder(repo: string, record: (type: string, data: unknown) => Promise<void>): Promise<FinderChoice> {
  let model: string;
  try {
    model = resolveModel(undefined, await loadConfig(repo)).model;
  } catch (err) {
    return { finder: null, why: (err as Error).message };
  }
  return selectFinder(model, { record });
}

partsCmd
  .command('verify')
  .description('check parts against outside sources and record the proof in docs/parts.verification.json; this version has the keyless web check (--web), whose results are advisory')
  .argument('[refs...]', 'refs or component ids to verify (default: every part)')
  .option('--source <id...>', 'only these sources (this version: web)')
  .option('--web', 'run the keyless web check: an LLM with web search proposes pages, copperhead fetches and proves every quote itself')
  .option('--web-limit <n>', 'most parts the web check searches in one run (default 25); the rest wait for the next run')
  .option('--offline', 'replay the recorded evidence from the local store; no network, no LLM')
  .option('--as-of <date>', 'the instant the verdicts are computed for (default: now; with --offline, each record\'s own)')
  .option('--strict', 'also exit 1 while any checked part is UNCONFIRMED')
  .option('--dry-run', 'check and report; write nothing')
  .action(async (refs: string[], opts: { source?: string[]; web?: boolean; webLimit?: string; offline?: boolean; asOf?: string; strict?: boolean; dryRun?: boolean }) => {
    const repo = repoOf(program.opts());
    const json = !!program.opts().json;
    // created only when a finder session writes to it, so a run that searches nothing leaves no run directory
    let transcript: Transcript | undefined;
    const record = (type: string, data: unknown) => (transcript ??= new Transcript(repo)).event(type, data);
    const log = (l: string) => (json ? console.error(l) : console.log(l));
    const nameTranscript = () => {
      if (transcript) log(`finder transcript: ${path.relative(repo, transcript.jsonlPath)}`);
    };
    try {
      const choice = opts.offline ? null : await configuredFinder(repo, record);
      const webLimit = opts.webLimit === undefined ? undefined : Number(opts.webLimit);
      const res = await runPartsVerify({
        repoRoot: repo,
        names: refs,
        ...(opts.source ? { sources: opts.source } : {}),
        web: opts.web ?? false,
        offline: opts.offline ?? false,
        ...(webLimit !== undefined ? { webLimit } : {}),
        ...(opts.asOf !== undefined ? { asOf: opts.asOf } : {}),
        strict: opts.strict ?? false,
        dryRun: opts.dryRun ?? false,
        finder: choice?.finder ?? null,
        ...(choice && !choice.finder ? { noFinderWhy: choice.why } : {}),
        log,
      });
      nameTranscript();
      if (json) console.log(JSON.stringify(res, null, 2));
      else for (const l of formatVerifyReport(res)) console.log(l);
      process.exit(res.exitCode);
    } catch (err) {
      nameTranscript();
      console.error((err as Error).message);
      process.exit(err instanceof VerifyUsageError || err instanceof RecordFileError ? 2 : 1);
    }
  });

partsCmd
  .command('accept')
  .description('record, offline, that one source is wrong about one field of a part (a catalog or page typo), so its mismatch stops blocking check and the export; the reason is committed beside it')
  .argument('<ref>', 'a ref, component id, or alternate MPN')
  .argument('<field>', 'the field the source gets wrong (never mpn or manufacturer)')
  .option('--source <id>', 'the source whose value is wrong (this version: web)')
  .option('--url <url>', 'for --source web: the page whose value is wrong')
  .option('--reason <text>', 'why the source is wrong and the manifest right, e.g. "datasheet p.3: 25 V"')
  .action(async (ref: string, field: string, opts: { source?: string; url?: string; reason?: string }) => {
    const repo = repoOf(program.opts());
    try {
      if (!opts.source) throw new PartsError('parts accept needs --source <id>: the source whose value is wrong. Nothing was written.');
      const res = await runPartsAccept({ repoRoot: repo, name: ref, field, source: opts.source, ...(opts.url !== undefined ? { url: opts.url } : {}), ...(opts.reason !== undefined ? { reason: opts.reason } : {}) });
      if (program.opts().json) console.log(JSON.stringify(res, null, 2));
      else {
        const where = res.acceptance.source === 'web' ? `the web (${res.acceptance.url})` : res.acceptance.source;
        console.log(`accepted: ${res.refs.join(', ') || res.acceptance.component} ${field} is not "${res.raw}" as ${where} says (${res.acceptance.reason})`);
        console.log(`wrote ${res.recordPath} (acceptances[${res.index}]); ${res.acceptance.component} is now ${res.status}${res.web ? `, ${res.web}` : ''}`);
        console.log('the acceptance lapses when the source states another value or the part data changes');
      }
      process.exit(0);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(err instanceof PartsError || err instanceof SecretRefusedError ? 2 : 1);
    }
  });

partsCmd
  .command('schema')
  .description('print the JSON Schema of a version 2 manifest, for an editor to check the file as you type')
  .action(() => {
    // A reader that stops early (`copperhead parts schema | head`) closes the pipe:
    // for a printed schema that is the reader's choice, not a failure, so exit
    // quietly instead of printing an EPIPE stack trace. Only here: a command that
    // reports a verdict (`check | head`) must keep failing when its output is cut.
    process.stdout.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') process.exit(0);
      throw err;
    });
    process.stdout.write(manifestSchemaText());
  });

program.parseAsync().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
