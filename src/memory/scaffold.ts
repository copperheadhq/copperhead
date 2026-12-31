import { readFile, writeFile, mkdir, readdir, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSymbols, pinNets, referencedSheetFiles, type SchematicSymbol, type PinNet } from '../kicad/sexp.js';
import { configPath, loadConfig, type CopperheadConfig } from '../config.js';
import { resolveInRepo } from '../util/paths.js';
import { ROUTER_DEFAULTS } from '../routing-engine/index.js';
import { ensureIgnored, GIT_ADD_EXCLUDES } from '../util/git.js';

export class InitError extends Error {}

export interface InitResult {
  created: string[];
  skipped: string[];
  refused: string[];
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

interface KicadFiles {
  sch: string[];
  pcb: string[];
  pro: string[];
}

/** Every project, schematic, and board file under searchRoot, shallowest first, then by path. */
async function listKicadFiles(searchRoot: string): Promise<KicadFiles> {
  const found: KicadFiles = { sch: [], pcb: [], pro: [] };
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      // KiCad's autosave copies are scratch files, never the design
      else if (entry.name.startsWith('_autosave-')) continue;
      else if (entry.name.endsWith('.kicad_sch')) found.sch.push(abs);
      else if (entry.name.endsWith('.kicad_pcb')) found.pcb.push(abs);
      else if (entry.name.endsWith('.kicad_pro')) found.pro.push(abs);
    }
  }
  await walk(searchRoot);
  const depth = (p: string): number => p.split(path.sep).length;
  for (const list of Object.values(found) as string[][]) {
    list.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
  }
  return found;
}

/** The file next to `file` with the same name and another extension (how KiCad ties a project together). */
const sibling = (file: string, ext: string): string => file.slice(0, -path.extname(file).length) + ext;

/** Schematics no other schematic under the search root includes as a sheet. */
async function rootSheets(schematics: string[]): Promise<string[]> {
  const children = new Set<string>();
  for (const s of schematics) for (const c of await referencedSheetFiles(s)) children.add(c);
  return schematics.filter((s) => !children.has(path.resolve(s)));
}

/**
 * The root schematic: the one named like a `.kicad_pro`, else one with a board
 * of the same name, else one that is not a sheet of another.
 */
async function pickSchematic(files: KicadFiles): Promise<string | null> {
  const project = files.pro.map((p) => sibling(p, '.kicad_sch')).find((s) => files.sch.includes(s));
  const paired = files.sch.find((s) => files.pcb.includes(sibling(s, '.kicad_pcb')));
  return project ?? paired ?? (await rootSheets(files.sch))[0] ?? files.sch[0] ?? null;
}

/**
 * The board for a schematic: the one with the same name. Failing that, only an
 * unambiguous one: a single root schematic and a single board that no other
 * project or schematic is named after.
 */
async function pickBoard(sch: string, files: KicadFiles): Promise<string | null> {
  const named = sibling(sch, '.kicad_pcb');
  if (files.pcb.includes(named)) return named;
  const [only, ...others] = files.pcb;
  if (!only || others.length) return null;
  const claimed = [...files.sch, ...files.pro].some((f) => sibling(f, '.kicad_pcb') === only);
  return !claimed && (await rootSheets(files.sch)).length === 1 ? only : null;
}

/** A configured KiCad path that still points at a file inside the repo, as an absolute path. */
function configuredFile(repoRoot: string, rel: string | null): string | null {
  if (!rel) return null;
  try {
    const abs = resolveInRepo(repoRoot, rel);
    return existsSync(abs) ? abs : null;
  } catch {
    return null; // outside the repo: detect again
  }
}

/** Whether the config file has a `board` key: loadConfig reads a missing one as null. */
async function namesBoard(repoRoot: string): Promise<boolean> {
  const text = await readFile(configPath(repoRoot), 'utf8');
  return 'board' in (JSON.parse(text.replace(/^\uFEFF/, '')) as object);
}

function bomTable(symbols: SchematicSymbol[]): string {
  const rows = symbols.map(
    (s) => `| ${s.ref} | ${s.value} | ${s.footprint} | UNVERIFIED | extracted from schematic by copperhead init |`,
  );
  return ['| Refdes | Value | Footprint | MPN | Rationale |', '|---|---|---|---|---|', ...rows].join('\n');
}

function pinoutTable(pins: PinNet[]): string {
  const rows = pins.map((p) => `| ${p.ref} | ${p.pinNumber} | ${p.pinName} | ${p.net ?? ''} | |`);
  return ['| Refdes | Pin | Name | Net | Notes |', '|---|---|---|---|---|', ...rows].join('\n');
}

function generateDocs(
  projectName: string,
  symbols: SchematicSymbol[],
  pins: PinNet[],
): Record<string, string> {
  const mcuRefs = new Set(symbols.filter((s) => s.ref.startsWith('U')).map((s) => s.ref));
  const mcuPins = pins.filter((p) => mcuRefs.has(p.ref));
  return {
    'SPEC.md': `# ${projectName} — Specification

What the device is, top-level constraints and budgets.

## Budgets

<!-- Add hard budgets here; copperhead treats them as constraints, e.g. -->
<!-- - sleep_current_uA: 25 -->

## Assumptions

<!-- Decisions the agent made without explicit direction are flagged ASSUMED here -->
`,
    'BOM.md': `# Bill of Materials

Every part: refdes, MPN, value, package, and WHY it was chosen. MPNs the agent
introduces without a datasheet check are flagged UNVERIFIED.

Value holds the component value only ("4.7uF", "1M", "500mAh Li-Po") — the
schematic stage draws it as the symbol's Value field, so a description there
collides with neighbouring symbols and fails the legibility gate. Prose belongs
in Rationale. One row per refdes; a grouped row ("C5-C8") matches no symbol.

${bomTable(symbols)}
`,
    'PINOUT.md': `# Pinout

Pin assignment extracted from the schematic. Check strapping/RTC notes before
reassigning pins.

${pinoutTable(mcuPins.length ? mcuPins : pins)}
`,
    'SUBSYSTEMS.md': `# Subsystems

Per-sheet values and reasoning (regulator, charger, RF, ...).

${[...new Set(symbols.map((s) => s.sheet))].map((sheet) => `## Sheet ${sheet}\n\n${symbols.filter((s) => s.sheet === sheet).map((s) => `- ${s.ref}: ${s.value}`).join('\n')}`).join('\n\n')}
`,
    'LAYOUT.md': `# Layout intent

Placement and routing intent: keepouts, pours, ESD placement.

## Draft quality

<!-- copperhead writes an honest assessment here after any layout pass -->
`,
    'DECISIONS.md': `# Decision log

Append-only. Every non-trivial agent decision lands here: date, run id,
decision, rationale, and what it affects. Entries are never rewritten.
`,
    'CHANGELOG.md': `# Design changelog

Append-only, newest first. One entry per committed copperhead run.
`,
  };
}

function copperheadReadme(config: CopperheadConfig): string {
  return `# .copperhead — copperhead working memory

Generated by \`copperhead init\`; regenerated on re-runs (do not hand-edit).

## config.json

- \`schematic\` / \`board\`: repo-relative paths to the KiCad files copperhead operates on (currently: ${config.schematic ?? 'none'} / ${config.board ?? 'none'})
- \`docs\`: design docs directory (docs-as-memory), default \`docs/\`
- \`model\`: default provider/model (\`codex\`, \`gpt-5\`, or \`claude\`); overridden by \`--model\` and \`COPPERHEAD_MODEL\`
- local Codex uses the saved \`codex login\`; set \`COPPERHEAD_CODEX_PATH\` only when the executable is not on \`PATH\`
- \`maxTurns\`: agent loop turn budget per run (default 40)
- \`maxRepairCycles\`: failed ERC/DRC repairs (a failing check no better than the last) before rollback (default 5)
- \`stageMaxTurns\`: per-stage turn budgets for \`create\`, keyed by stage name; a stage without an entry starts at \`maxTurns\`
- \`maxStageRetries\`: automatic retries per \`create\` stage (default 2). An attempt that ran out of turns retries with 1.5× the turns, never above 3× the stage's starting budget. A refusal whose \`blockers\` name a registered constraint stops the pipeline for a decision instead: the terminal and the attempt's summary name the constraint, its required value and the failing candidate, and re-running \`create\` resumes at that stage
- \`budgets\`: free-form hard constraints (e.g. \`"sleep_current_uA": 25\`); surfaced verbatim into every run's system prompt
- \`generatedHashes\`: content hashes of generated docs, used to detect hand edits on re-init
- \`legibility\` (optional): schematic legibility checker tuning. \`legibility.thresholds\` accepts \`gridPitch\` (default 1.27mm), \`minPitch\` (2.54mm edge-to-edge between symbol bodies), \`utilization\` (0.5 of the usable frame), \`maxWireLength\` (50.8mm), and \`familyCap\` (10 findings per family per sheet). \`legibility.severity.<kind>\` overrides any check family to \`error\`, \`advisory\`, or \`off\` (disables it). Absent keys use the defaults; \`check\` reports findings without failing, the \`create\` schematic stage gates on error-severity findings. \`legibility.score.weights.<metric>\` and \`legibility.score.floor\` tune the quantitative scorer.
- \`router\` (optional): the autorouter \`create\` uses to route the layout-draft board, and \`auto_route\` uses in a run. \`router.engine\` (default \`freerouting\`), \`router.freeroutingJar\` (path to the Freerouting jar; or set \`COPPERHEAD_FREEROUTING_JAR\`), \`router.threads\` (default ${ROUTER_DEFAULTS.threads}, so repeated runs are comparable), \`router.maxPasses\` (default ${ROUTER_DEFAULTS.maxPasses}), \`router.timeoutSec\` (default ${ROUTER_DEFAULTS.timeoutSec}; the router's runs in one route share it; exporting the board, DRC and refilling pours come on top), \`router.groundVias\` (default true: stitch ground pours on two or more layers with a grid of vias), \`router.groundViaPitchMm\` (the grid's pitch, 0.5 to 50 mm; by default from the board's size, 2 to 5 mm), \`router.powerWidths\` (default true: route power nets left in the Default net class wider, within their pads). Routing needs the Java runtime the jar needs (25 or later for Freerouting 2.6), the jar, and KiCad's own pcbnew (its bundled Python, or \`COPPERHEAD_KICAD_PYTHON\`); \`copperhead doctor\` says which are present. copperhead never downloads the router (Freerouting is GPL-3.0 and runs as a separate program). Without one, the board stays unrouted and Draft quality says so; \`check\` never routes.

## constraints.json

Machine-readable constraint registry. Each key maps to \`{ min/max/forbidden/value, source, affects[] }\`.
\`source\` points at the doc or spec that states the constraint; \`affects\` lists the
refdes/nets/zones to revisit when the constraint changes. Kept in sync with the
docs in the same tool turn (dual write).

## runs/

One directory per \`do\`/\`create\`/\`sync\` run: \`transcript.jsonl\` (full audit
trail) and \`summary.md\` (human-readable: request, plan, files touched,
verification results, decisions, open obligations). Both redact secrets at
write time. This directory is gitignored. A run that fails or refuses after
touching files leaves that work in a git stash entry named
\`copperhead failed run <run-id>\` (the run dir's name); a docs-only \`create\`
stage retries from it, and \`git stash apply\` recovers it by hand.

## cache/

Library lookups (symbol pin tables, footprint pad sets) keyed by the library
file's path and modification time, so a retried stage, the schematic stage and
\`check\` do not re-parse unchanged KiCad libraries. Disposable and gitignored:
delete it at any time and it is rebuilt.

## docs/parts.intent.json (in the docs directory, not here)

The parts manifest \`create\` writes in part selection: one entry per refdes
with the verified symbol, footprint and MPN. \`docs/BOM.md\` is rendered from
it by the \`draft_bom\` tool; edit the manifest, not the table, and \`check\`
reports a BOM.md that no longer matches its render as drift. A part bought but
not placed (a battery with leads) is \`"offBoard": true\`; a board feature
with nothing to buy (a mounting hole) is \`"noPart": true\`. \`export bom\`
keeps the first off the assembly BOM and the second off every order.
`;
}

const HOOK_MARKER = '# installed by copperhead init';

/** The hook init wrote before #602: `copperhead` from PATH, or every commit fails. */
const PATH_ONLY_HOOK = `#!/bin/sh
${HOOK_MARKER}
# Hand edits that desync docs, constraints, or the schematic fail at commit time.
exec copperhead check
`;

/** The copperhead the pre-commit hook runs when its PATH has none. */
export interface HookEntry {
  /** The node binary. */
  node: string;
  /** The CLI entry node runs: the package's dist/cli.js. */
  cli: string;
}

/**
 * The node binary and CLI entry of the copperhead running now. src/memory/ and
 * dist/memory/ both sit two levels below the package root, so this names
 * dist/cli.js from either.
 */
function runningCopperhead(): HookEntry {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  return { node: process.execPath, cli: path.join(root, 'dist', 'cli.js') };
}

/**
 * `s` as one sh word: single-quoted, so spaces and `$` stay literal. A Windows
 * path takes forward slashes, which Git for Windows' sh reads.
 */
function shWord(s: string, p: path.PlatformPath): string {
  return `'${s.split(p.sep).join('/').replace(/'/g, `'\\''`)}'`;
}

/**
 * The pre-commit hook init installs. It runs `copperhead check` from PATH, as
 * the user's terminal would. When PATH has no copperhead (an npx run, a source
 * checkout, a Node version manager a GUI git client does not load) it runs the
 * copperhead that installed it (#602). With neither, it refuses the commit and
 * says how to fix that, rather than letting a hand edit through unchecked.
 * `p` is injectable so a test can apply Windows path rules on any host.
 */
export function preCommitHook(entry: HookEntry, p: path.PlatformPath = path): string {
  return `#!/bin/sh
${HOOK_MARKER}
# Hand edits that desync docs, constraints, or the schematic fail at commit time.
# Re-running copperhead init repoints this hook; once you edit it, init leaves it alone.
if command -v copperhead >/dev/null 2>&1; then
  exec copperhead check
fi
# No copperhead on the PATH git gives hooks (npx, a source checkout, a Node
# version manager a GUI client does not load): run the one that installed this.
node=${shWord(entry.node, p)}
cli=${shWord(entry.cli, p)}
if [ -x "$node" ] && [ -f "$cli" ]; then
  exec "$node" "$cli" check
fi
printf '%s\\n' \\
  "copperhead pre-commit: cannot run copperhead check. copperhead is not on PATH, and the" \\
  "copperhead that installed this hook is gone: $node $cli" \\
  "Install copperhead on the PATH (npm install -g copperhead), or re-run copperhead init" \\
  "with the copperhead you use now to point this hook at it." \\
  "To commit once without the check: git commit --no-verify" >&2
exit 1
`;
}

/**
 * Whether `text` is a hook init wrote and nobody has edited since: the PATH-only
 * hook of earlier versions, or this version's hook for some install. Only those
 * are rewritten; any other hook is the user's and stays as it is.
 */
function isUneditedInitHook(text: string): boolean {
  if (text === PATH_ONLY_HOOK) return true;
  const recorded = (name: string): string | undefined =>
    new RegExp(`^${name}='(.*)'$`, 'm').exec(text)?.[1]?.replace(/'\\''/g, "'");
  const node = recorded('node');
  const cli = recorded('cli');
  return node !== undefined && cli !== undefined && text === preCommitHook({ node, cli });
}

async function installPreCommitHook(repoRoot: string, entry: HookEntry): Promise<string | null> {
  const hooksDir = path.join(repoRoot, '.git', 'hooks');
  if (!existsSync(hooksDir)) return null;
  const hookPath = path.join(hooksDir, 'pre-commit');
  const script = preCommitHook(entry);
  if (existsSync(hookPath)) {
    const existing = await readFile(hookPath, 'utf8');
    if (existing === script) return null; // idempotent
    if (!isUneditedInitHook(existing)) return null; // never clobber a user's own hook
  }
  await writeFile(hookPath, script, 'utf8');
  await chmod(hookPath, 0o755);
  return hookPath;
}

export interface InitOptions {
  repoRoot: string;
  searchPath?: string;
  force?: boolean;
  installHooks?: boolean;
  /**
   * The copperhead the pre-commit hook runs when its PATH has none. Defaults
   * to the one running init; a test injects its own.
   */
  hookEntry?: HookEntry;
}

/**
 * A repo-relative path as config.json stores it: forward slashes on every
 * platform. config.json is committed, and a Windows `hardware\board.kicad_sch`
 * names no file on Linux or macOS. `p` is injectable so a test can apply
 * Windows path rules on any host.
 */
export function toConfigRel(repoRoot: string, abs: string, p: path.PlatformPath = path): string {
  return p.relative(repoRoot, abs).split(p.sep).join('/');
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const { repoRoot } = opts;
  // AC-4.2: the search root comes from an untrusted caller — a CLI flag, and
  // now an MCP tool input chosen by a host agent. Bare path.resolve lets an
  // absolute or `../` value win outright, which would scaffold this repo's docs
  // from a foreign project and durably write an out-of-repo config.schematic
  // that every later check/do would then operate on. Contain it like every
  // other file path in the codebase.
  const searchRoot = resolveInRepo(repoRoot, opts.searchPath ?? '.');
  const config = await loadConfig(repoRoot);
  const files = await listKicadFiles(searchRoot);
  // a configured schematic that still exists wins over detection, so a hand
  // correction survives a re-run; an explicit search path asks to detect again
  const kept = opts.searchPath === undefined ? configuredFile(repoRoot, config.schematic) : null;
  const sch = kept ?? (await pickSchematic(files));
  if (!sch) {
    throw new InitError(
      `no .kicad_sch found under ${path.relative(repoRoot, searchRoot) || '.'} — point copperhead at a KiCad project (copperhead init --path <dir>)`,
    );
  }

  // beside a kept schematic, `board: null` is a choice too, not a gap to fill
  const excluded = kept !== null && config.board === null && (await namesBoard(repoRoot));
  // without its schematic the board is detected again too, so the two never come from different projects
  const keptBoard = kept !== null ? configuredFile(repoRoot, config.board) : null;
  const pcb = excluded ? null : (keptBoard ?? (await pickBoard(sch, files)));
  config.schematic = toConfigRel(repoRoot, sch);
  config.board = pcb ? toConfigRel(repoRoot, pcb) : null;

  const symbols = await listSymbols(sch);
  const pins = await pinNets(sch);
  const projectName = path.basename(sch, '.kicad_sch');
  const docs = generateDocs(projectName, symbols, pins);

  const docsDir = path.join(repoRoot, config.docs);
  await mkdir(docsDir, { recursive: true });

  const result: InitResult = { created: [], skipped: [], refused: [] };
  const hashes: Record<string, string> = { ...(config.generatedHashes ?? {}) };
  const appendOnly = new Set(['DECISIONS.md', 'CHANGELOG.md']);

  for (const [name, content] of Object.entries(docs)) {
    const p = path.join(docsDir, name);
    const rel = path.join(config.docs, name);
    if (!existsSync(p)) {
      await writeFile(p, content, 'utf8');
      hashes[name] = sha(content);
      result.created.push(rel);
      continue;
    }
    if (appendOnly.has(name)) {
      result.skipped.push(rel); // append-only docs are never regenerated
      continue;
    }
    const current = await readFile(p, 'utf8');
    if (hashes[name] === sha(current)) {
      if (current === content) {
        result.skipped.push(rel);
      } else if (opts.force) {
        await writeFile(p, content, 'utf8');
        hashes[name] = sha(content);
        result.created.push(rel);
      } else {
        // schematic changed since generation but doc untouched: safe to refresh
        await writeFile(p, content, 'utf8');
        hashes[name] = sha(content);
        result.created.push(rel);
      }
    } else if (opts.force) {
      await writeFile(p, content, 'utf8');
      hashes[name] = sha(content);
      result.created.push(rel);
    } else {
      result.refused.push(rel);
    }
  }

  config.generatedHashes = hashes;
  const cfgPath = configPath(repoRoot);
  await mkdir(path.dirname(cfgPath), { recursive: true });
  await writeFile(cfgPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  // generated documentation, always refreshed (design D12)
  await writeFile(path.join(repoRoot, '.copperhead', 'README.md'), copperheadReadme(config), 'utf8');

  // the run logs and .env stay out of every commit from the first one on
  // (AC-4.3); stage commits also ensure this, but `init` is where a project starts
  const hadIgnore = existsSync(path.join(repoRoot, '.gitignore'));
  const ignored = await ensureIgnored(repoRoot, GIT_ADD_EXCLUDES);
  if (ignored.length) result.created.push(hadIgnore ? `.gitignore (added ${ignored.join(', ')})` : '.gitignore');

  if (opts.installHooks !== false) {
    const hook = await installPreCommitHook(repoRoot, opts.hookEntry ?? runningCopperhead());
    if (hook) result.created.push(path.relative(repoRoot, hook));
  }

  return result;
}
