import { execa, ExecaError } from 'execa';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { duplicateFootprintRefs, normalizeReport, type CheckReport } from './report.js';
import { PreflightError, isNotFoundError } from '../util/preflight.js';

export class KicadCliMissingError extends PreflightError {
  constructor(platform = process.platform) {
    const isWin = platform === 'win32';
    const isMac = platform === 'darwin';

    const locationHint = isWin
      ? 'ensure kicad-cli.exe is on PATH (typically in C:\\Program Files\\KiCad\\<version>\\bin)'
      : isMac
        ? 'ensure the kicad-cli binary is on PATH (on macOS it ships inside KiCad.app/Contents/MacOS)'
        : 'ensure the kicad-cli binary is on PATH (typically /usr/bin/kicad-cli)';

    const envHint = isWin
      ? 'or set COPPERHEAD_KICAD_CLI="C:\\Program Files\\KiCad\\10.0\\bin\\kicad-cli.exe"'
      : isMac
        ? 'or set COPPERHEAD_KICAD_CLI=/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli'
        : 'or set COPPERHEAD_KICAD_CLI=/usr/bin/kicad-cli';

    super(
      'kicad-cli not found on PATH',
      'copperhead verifies every mutation with kicad-cli ERC/DRC; without it no edit can be checked, so no run can start',
      [
        'install KiCad ≥ 8: https://www.kicad.org/download/',
        locationHint,
        envHint,
        'confirm with "kicad-cli version", then rerun',
      ],
    );
    this.name = 'KicadCliMissingError';
  }
}

/**
 * `COPPERHEAD_KICAD_CLI` points somewhere that does not exist. Distinct from
 * KicadCliMissingError because the advice is the opposite: the override was
 * seen and rejected, so telling the user to set it would be nonsense.
 */
export class KicadCliBadOverrideError extends PreflightError {
  constructor(configured: string, platform = process.platform) {
    const isWin = platform === 'win32';
    const isMac = platform === 'darwin';

    const checkHint = isWin
      ? `check the path in PowerShell: Test-Path "${configured}"`
      : `check the path: ls -l "${configured}"`;

    const locationHint = isWin
      ? 'on Windows the binary typically lives at C:\\Program Files\\KiCad\\<version>\\bin\\kicad-cli.exe'
      : isMac
        ? 'on macOS the binary lives at /Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli'
        : 'on Linux the binary typically lives at /usr/bin/kicad-cli';

    const confirmHint = isWin
      ? 'confirm with "& $env:COPPERHEAD_KICAD_CLI version", then rerun'
      : 'confirm with "$COPPERHEAD_KICAD_CLI" version, then rerun';

    super(
      `COPPERHEAD_KICAD_CLI points to a path that does not exist: ${configured}`,
      'the override wins over PATH, so falling back silently would run a different binary than the one you named and make the failure impossible to diagnose',
      [
        checkHint,
        locationHint,
        'or unset COPPERHEAD_KICAD_CLI to fall back to PATH',
        confirmHint,
      ],
    );
    this.name = 'KicadCliBadOverrideError';
  }
}

/** Well-known install locations when `kicad-cli` is not on PATH (macOS app bundle). */
const MACOS_FALLBACK_BINARIES = [
  '/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli',
  '/Applications/KiCad-10.0/KiCad.app/Contents/MacOS/kicad-cli',
  '/Applications/KiCad-9.0/KiCad.app/Contents/MacOS/kicad-cli',
  '/Applications/KiCad-8.0/KiCad.app/Contents/MacOS/kicad-cli',
];

/**
 * Minimum KiCad major version accepted for ERC/DRC and candidate discovery.
 * Re-used by doctor.ts to ensure CLI discovery and environment preflight
 * enforce the same version floor.
 */
export const MIN_KICAD_MAJOR = 8;

const DEFAULT_WIN_ROOTS = [
  process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'KiCad') : 'C:/Program Files/KiCad',
  'C:/Program Files/KiCad',
  'C:/Program Files (x86)/KiCad',
];

/**
 * Return default fallback candidate paths for macOS and Windows standard KiCad installations.
 * On Windows, version-numbered directories (e.g. 10.0, 9.0, 8.0) under the KiCad root
 * are probed in descending numerical order, mirroring symlib.ts.
 */
export function defaultFallbackBinaries(
  winRoots: readonly string[] = DEFAULT_WIN_ROOTS,
  macosBinaries: readonly string[] = MACOS_FALLBACK_BINARIES,
): string[] {
  const candidates: string[] = [...macosBinaries];
  const seenRoots = new Set<string>();

  for (const winRoot of winRoots) {
    const normalized = path.normalize(winRoot).toLowerCase();
    if (seenRoots.has(normalized)) continue;
    seenRoots.add(normalized);

    if (!existsSync(winRoot)) continue;
    try {
      const entries = readdirSync(winRoot, { withFileTypes: true });
      const versions = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        // Only include versions that meet the minimum supported KiCad major.
        // This prevents a stale KiCad 7.x install from silently becoming the
        // ERC/DRC binary while doctor correctly reports FAIL for it.
        .filter((name) => {
          const major = Number(name.split('.')[0]);
          return Number.isFinite(major) && major >= MIN_KICAD_MAJOR;
        })
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

      for (const version of versions) {
        candidates.push(
          path.join(winRoot, version, 'bin', 'kicad-cli.exe'),
          path.join(winRoot, version, 'bin', 'kicad-cli.cmd'),
          path.join(winRoot, version, 'bin', 'kicad-cli.bat'),
          path.join(winRoot, version, 'bin', 'kicad-cli'),
        );
      }
    } catch {
      // not readable / not a directory; versioned candidates unavailable, but
      // the unversioned bin/ fallback below is still worth probing.
    }
    // Unversioned fallback: pushed unconditionally so a readdirSync failure
    // (e.g. ENOTDIR) on the root itself doesn't also suppress this probe.
    candidates.push(
      path.join(winRoot, 'bin', 'kicad-cli.exe'),
      path.join(winRoot, 'bin', 'kicad-cli.cmd'),
      path.join(winRoot, 'bin', 'kicad-cli.bat'),
      path.join(winRoot, 'bin', 'kicad-cli'),
    );
  }

  return candidates;
}

let fallbackBinariesOverride: readonly string[] | null = null;
let fallbackWinRootsOverride: readonly string[] | null = null;

let cachedBinary: string | null | undefined;

/**
 * Resolve the kicad-cli executable: `COPPERHEAD_KICAD_CLI` > PATH name
 * (`kicad-cli`). On PATH miss, `runKicad` falls back to macOS KiCad.app paths
 * and Windows standard installation paths.
 */
export function resolveKicadCli(): string {
  if (cachedBinary !== undefined) {
    if (cachedBinary === null) throw new KicadCliMissingError();
    return cachedBinary;
  }
  const fromEnv = envOverride();
  if (fromEnv) {
    cachedBinary = fromEnv;
    return fromEnv;
  }
  cachedBinary = 'kicad-cli';
  return cachedBinary;
}

/**
 * The `COPPERHEAD_KICAD_CLI` override, or null when unset. Set-but-missing is
 * a hard error rather than a silent fallthrough to PATH: the user told us
 * which binary to run, and quietly running a different one (or reporting
 * "not found on PATH" with advice to set the variable they already set) is
 * the worst possible answer.
 */
function envOverride(): string | null {
  const fromEnv = process.env.COPPERHEAD_KICAD_CLI?.trim();
  if (!fromEnv) return null;
  if (!existsSync(fromEnv)) throw new KicadCliBadOverrideError(fromEnv);
  return fromEnv;
}

/**
 * After ENOENT on PATH, retry with known install paths (macOS app bundles, Windows standard paths).
 *
 * Deliberately does not re-read `COPPERHEAD_KICAD_CLI`: this is reached only
 * when resolveKicadCli() cached the bare PATH name, which in turn happens only
 * when the override was unset (set-but-missing throws there instead), so an
 * override re-check here could never fire.
 */
function fallbackAfterMissing(): string {
  // Fixture Windows roots replace the whole probe: a real KiCad.app on the
  // host must not shadow them.
  const candidates =
    fallbackBinariesOverride ??
    defaultFallbackBinaries(
      fallbackWinRootsOverride ?? undefined,
      fallbackWinRootsOverride ? [] : undefined,
    );
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedBinary = candidate;
      return candidate;
    }
  }
  cachedBinary = null;
  throw new KicadCliMissingError();
}

/**
 * Options for internal process-killing operations in killProcessTree.
 * Allows deterministic unit testing of decision branches and executable selection
 * across platforms without mutating global state or targeting real host processes.
 */
export interface ProcessTreeKillOps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFileSync?: (
    file: string,
    args: string[],
    options: { stdio: 'ignore'; windowsHide: boolean; timeout: number },
  ) => void;
  kill?: (pid: number, signal?: string | number) => void;
}

/**
 * Resolve the taskkill executable path on Windows using SystemRoot or windir,
 * falling back to bare 'taskkill' when both are unset or empty.
 */
export function resolveTaskkillBinary(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.SystemRoot, env.systemroot, env.windir, env.WINDIR];
  for (const candidate of candidates) {
    if (candidate && candidate.trim() !== '') {
      return path.win32.join(candidate, 'System32', 'taskkill.exe');
    }
  }
  return 'taskkill';
}

/**
 * Safely terminate a spawned process tree.
 * On Windows, taskkill is scoped to the specified process ID and its descendants.
 * On POSIX, the caller must have spawned the child as a process-group leader so
 * the negative PID reaches every descendant.
 */
export function killProcessTree(
  pid: number | undefined,
  processGroup = false,
  ops?: ProcessTreeKillOps,
): void {
  if (!pid || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
  const currentPlatform = ops?.platform ?? process.platform;
  if (currentPlatform === 'win32') {
    try {
      const taskkillBin = resolveTaskkillBinary(ops?.env ?? process.env);
      const runExec = ops?.execFileSync ?? execFileSync;
      runExec(taskkillBin, ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2000,
      });
    } catch {
      // Process may have already exited or taskkill returned non-zero
    }
    return;
  }

  const runKill = ops?.kill ?? process.kill;
  if (processGroup) {
    try {
      runKill(-pid, 'SIGKILL');
      return;
    } catch {
      // The child may not be a group leader, or every group member has exited
    }
  }
  try {
    runKill(pid, 'SIGKILL');
  } catch {
    // Process may have already exited
  }
}

export type BoundedProcessResult = Awaited<ReturnType<typeof execa>> & {
  /** True when the deadline expired before the subprocess completed. */
  timedOut?: boolean;
};

/**
 * Execute an external CLI subprocess with deadline enforcement.
 * Timed-out processes are force-killed as a tree so wrappers cannot leave
 * descendants holding inherited stdio descriptors open.
 */
export async function execBoundedProcess(
  bin: string,
  args: string[],
  timeoutMs?: number,
): Promise<BoundedProcessResult> {
  if (!timeoutMs || timeoutMs <= 0) {
    return execa(bin, args, { reject: false });
  }

  const controller = new AbortController();
  const useProcessGroup = process.platform !== 'win32';
  const subprocess = execa(bin, args, {
    reject: false,
    cancelSignal: controller.signal,
    killSignal: 'SIGKILL',
    detached: useProcessGroup,
  });

  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    killProcessTree(subprocess.pid, useProcessGroup);
    controller.abort();
  }, timeoutMs);

  try {
    const res = await subprocess;
    if (didTimeout) {
      res.timedOut = true;
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function runKicad(args: string[], opts?: { reject?: boolean; timeout?: number }): Promise<BoundedProcessResult> {
  let bin = resolveKicadCli();
  let res = await execBoundedProcess(bin, args, opts?.timeout);
  if (res.failed && isNotFoundError(res)) {
    if (bin === 'kicad-cli') {
      bin = fallbackAfterMissing();
      res = await execBoundedProcess(bin, args, opts?.timeout);
    } else {
      throw new KicadCliMissingError();
    }
  }
  if (res.failed && isNotFoundError(res)) {
    throw new KicadCliMissingError();
  }
  if (opts?.reject === false) return res;
  if (res.failed) {
    throw Object.assign(new Error(String(res.stderr || res.stdout || `kicad-cli exited ${res.exitCode}`)), res);
  }
  return res;
}

/** Test helper: clear the resolved-binary cache. */
export function resetKicadCliCache(): void {
  cachedBinary = undefined;
  cachedMajor = undefined;
  cachedRefill = undefined;
  cachedResave = undefined;
}

/**
 * Test helper: point the app-bundle / binary probe at fixture paths, or call with no
 * argument to restore the default dynamic list.
 */
export function setKicadFallbackBinaries(paths?: readonly string[]): void {
  fallbackBinariesOverride = paths ?? null;
  fallbackWinRootsOverride = null;
}

/**
 * Test helper: point the Windows installation discovery probe at fixture roots, or call
 * with no argument to restore the default search roots. While set, the macOS app-bundle
 * paths are not probed, so a KiCad.app on the host cannot shadow the fixtures.
 */
export function setKicadFallbackWinRoots(roots?: readonly string[]): void {
  fallbackWinRootsOverride = roots ?? null;
  fallbackBinariesOverride = null;
}

export interface KicadCliVersionOptions {
  timeout?: number;
}

export async function kicadCliVersion(opts?: KicadCliVersionOptions): Promise<string> {
  const res = await runKicad(['version'], { ...opts, reject: false });
  if (res.timedOut) {
    throw new Error('kicad-cli version probe exceeded its deadline');
  }
  if (res.failed) {
    throw Object.assign(new Error(String(res.stderr || res.stdout || `kicad-cli exited ${res.exitCode}`)), res);
  }
  return String(res.stdout ?? '').trim();
}

let cachedMajor: Promise<number | null> | undefined;

/**
 * The running kicad-cli's major version (10 for "10.0.4"), or null when it
 * cannot be read. Library lookups use it to read the same KiCad's config and
 * libraries that DRC will, not whichever install is newest. Cached per process.
 */
export function kicadMajorVersion(): Promise<number | null> {
  cachedMajor ??= kicadCliVersion().then(
    (v) => {
      const major = Number(/(\d+)\.\d+/.exec(v)?.[1]);
      return Number.isFinite(major) ? major : null;
    },
    () => null,
  );
  return cachedMajor;
}

async function runCheck(
  kind: 'erc' | 'drc',
  filePath: string,
  extraArgs: string[] = [],
  /** When set, any other exit code throws, even with a report written. */
  exitCodes?: readonly number[],
): Promise<CheckReport> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-'));
  const out = path.join(dir, `${kind}.json`);
  const sub = kind === 'erc' ? ['sch', 'erc'] : ['pcb', 'drc'];
  // the board DRC reads, read first: a shared reference on it is never one
  // footprint's own geometry (AC-15.41). A board this cannot read gets no
  // finding excused, rather than every one that names a single reference.
  const duplicateRefs = kind === 'drc' ? await readFile(filePath, 'utf8').then(duplicateFootprintRefs, () => null) : undefined;
  try {
    const res = await runKicad(
      [...sub, '--format', 'json', '--exit-code-violations', '--output', out, ...extraArgs, filePath],
      { reject: false },
    );
    if (exitCodes && !exitCodes.includes(res.exitCode ?? -1)) {
      const detail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
      throw new Error(`kicad-cli ${kind} ${extraArgs.join(' ')} failed (exit ${res.exitCode}): ${detail || '(no output)'}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(out, 'utf8'));
    } catch {
      // No report on disk means kicad-cli bailed before checking — usually the
      // design file itself failed to load (syntax/schema corruption). The
      // raw readFile ENOENT told the agent nothing actionable; kicad-cli's
      // own output at least names the failure.
      const detail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
      throw new Error(
        `kicad-cli ${kind} produced no report — the ${kind === 'erc' ? 'schematic' : 'board'} file likely fails to load in KiCad. kicad-cli output: ${detail || '(none)'}`,
      );
    }
    return normalizeReport(raw, kind, duplicateRefs === null ? { excuse: false } : duplicateRefs ? { duplicateRefs } : {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function runErc(schPath: string): Promise<CheckReport> {
  return runCheck('erc', schPath);
}

/**
 * Cheap loadability probe for a KiCad file: asks kicad-cli for a throwaway
 * export and reports the failure text if the file won't load. Text edits on
 * s-expression sources can silently corrupt the file; catching that at edit
 * time (with KiCad's own error) beats an opaque failure at ERC/DRC time.
 * Returns null when the file loads.
 */
/**
 * Only schematics and boards have a cheap standalone load probe. Project
 * files and symbol/footprint libraries do not: feeding them to a sch/pcb
 * export "probe" would reject perfectly good files.
 */
export function isProbeableKicadFile(p: string): boolean {
  return /\.kicad_(sch|pcb)$/.test(p);
}

export async function kicadLoadError(filePath: string): Promise<string | null> {
  if (!isProbeableKicadFile(filePath)) return null;
  const isSch = filePath.endsWith('.kicad_sch');
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-validate-'));
  const args = isSch
    ? ['sch', 'export', 'netlist', '--output', path.join(dir, 'probe.net'), filePath]
    : ['pcb', 'export', 'pos', '--output', path.join(dir, 'probe.pos'), filePath];
  try {
    const res = await runKicad(args, { reject: false });
    if (res.exitCode === 0) return null;
    return [res.stderr, res.stdout].filter(Boolean).join('\n').trim() || `kicad-cli exited ${res.exitCode}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function runDrc(pcbPath: string): Promise<CheckReport> {
  return runCheck('drc', pcbPath);
}

let cachedRefill: Promise<boolean> | undefined;

/** Whether `pcb drc --help` text offers both flags zone refill needs. */
export function hasZoneRefillFlags(helpText: string): boolean {
  return /--refill-zones\b/.test(helpText) && /--save-board\b/.test(helpText);
}

/**
 * Whether this kicad-cli can refill zones during DRC and save the result
 * (`pcb drc --refill-zones --save-board`, KiCad 9 and later). Without both,
 * callers keep plain DRC. Cached per process; `resetKicadCliCache` clears it.
 */
export function zoneRefillSupported(): Promise<boolean> {
  cachedRefill ??= runKicad(['pcb', 'drc', '--help'], { reject: false }).then(
    (res) => hasZoneRefillFlags(`${String(res.stdout ?? '')}\n${String(res.stderr ?? '')}`),
    () => false,
  );
  return cachedRefill;
}

/**
 * DRC after KiCad refills every zone, then saves the refilled board over
 * `scratchPath`. kicad-cli saves the whole file in its own format (a KiCad 8
 * board comes back as a KiCad 10 one), so this is for a scratch copy only:
 * src/kicad/zones.ts splices the fills from it back into the design file's
 * own text. Never point it at a design file.
 */
export function refillAndSave(scratchPath: string): Promise<CheckReport> {
  // 0 is a clean DRC and 5 one with violations; a board kicad-cli refilled but
  // could not save exits 4 with the report written and the old fills on disk,
  // which would otherwise read as fills already current
  return runCheck('drc', scratchPath, ['--refill-zones', '--save-board'], [0, 5]);
}

let cachedResave: Promise<boolean> | undefined;

/** Whether `pcb upgrade --help` text offers `--force`, which resaves a board already in the current format. */
export function hasBoardResaveFlag(helpText: string): boolean {
  return /--force\b/.test(helpText);
}

/**
 * Whether this kicad-cli can load a board and save it back unchanged
 * (`pcb upgrade --force`). Cached per process; `resetKicadCliCache` clears it.
 */
export function boardResaveSupported(): Promise<boolean> {
  cachedResave ??= runKicad(['pcb', 'upgrade', '--help'], { reject: false }).then(
    (res) => hasBoardResaveFlag(`${String(res.stdout ?? '')}\n${String(res.stderr ?? '')}`),
    () => false,
  );
  return cachedResave;
}

/**
 * Load the board at `scratchPath` and save it over itself in kicad-cli's own
 * format, without refilling zones: the board exactly as KiCad reads it. The
 * zone filler compares the fills in this copy with the ones KiCad computed.
 * It rewrites the whole file, so it is for a scratch copy only. Throws with
 * kicad-cli's output when the board does not load or save.
 */
export async function resaveBoard(scratchPath: string): Promise<void> {
  const res = await runKicad(['pcb', 'upgrade', '--force', scratchPath], { reject: false });
  if (res.exitCode !== 0) {
    const detail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
    throw new Error(`kicad-cli could not load and save the board: ${detail || `exit ${res.exitCode}`}`);
  }
}

/**
 * Unrouted connections on a board given as text (a run's starting board, say).
 * Connectivity depends only on the board's own copper, so a lone temp copy
 * gives the same count as the board in place.
 */
export async function unroutedCount(boardText: string): Promise<number> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-unrouted-'));
  try {
    const probe = path.join(dir, 'baseline.kicad_pcb');
    await writeFile(probe, boardText, 'utf8');
    return (await runDrc(probe)).unrouted ?? 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The schematic's KiCad netlist (kicadsexpr), as text. Throws kicad-cli's own error. */
export async function exportNetlist(schPath: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-netlist-'));
  const out = path.join(dir, 'board.net');
  try {
    const res = await runKicad(['sch', 'export', 'netlist', '--output', out, schPath], { reject: false });
    if (res.exitCode !== 0 || !existsSync(out)) {
      const detail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
      throw new Error(`kicad-cli could not export the schematic netlist: ${detail || `exit ${res.exitCode}`}`);
    }
    return await readFile(out, 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface FabExportResult {
  produced: string[];
  failed: { artifact: string; reason: string }[];
}

/**
 * Export the fabrication package (SPEC §2.5 outputs): gerbers + drill, DXF and
 * STEP outline, SVG renders. Each artifact fails independently with a reason so
 * a missing STEP exporter never sinks the rest of the package.
 */
export async function exportFab(pcbPath: string, schPath: string | null, outDir: string): Promise<FabExportResult> {
  const result: FabExportResult = { produced: [], failed: [] };
  const jobs: { artifact: string; args: string[] }[] = [
    { artifact: 'gerbers', args: ['pcb', 'export', 'gerbers', '--output', path.join(outDir, 'gerbers'), pcbPath] },
    { artifact: 'drill', args: ['pcb', 'export', 'drill', '--output', path.join(outDir, 'gerbers'), pcbPath] },
    { artifact: 'outline.dxf', args: ['pcb', 'export', 'dxf', '--output', path.join(outDir, 'outline.dxf'), '--layers', 'Edge.Cuts', pcbPath] },
    { artifact: 'board.step', args: ['pcb', 'export', 'step', '--output', path.join(outDir, 'board.step'), pcbPath] },
    { artifact: 'board.svg', args: ['pcb', 'export', 'svg', '--output', path.join(outDir, 'board.svg'), '--layers', 'F.Cu,B.Cu,Edge.Cuts', pcbPath] },
  ];
  if (schPath) {
    jobs.push({ artifact: 'schematic.svg', args: ['sch', 'export', 'svg', '--output', path.join(outDir, 'renders'), schPath] });
  }
  for (const job of jobs) {
    try {
      await runKicad(job.args);
      result.produced.push(job.artifact);
    } catch (err) {
      if (err instanceof KicadCliMissingError) throw err;
      result.failed.push({ artifact: job.artifact, reason: String((err as ExecaError).stderr ?? (err as Error).message).slice(0, 200) });
    }
  }
  return result;
}

/** Export an SVG render of a schematic or board; returns the output directory. */
export async function exportSvg(kind: 'sch' | 'pcb', filePath: string, outDir: string): Promise<string> {
  const args =
    kind === 'sch'
      ? ['sch', 'export', 'svg', '--output', outDir, filePath]
      : ['pcb', 'export', 'svg', '--output', path.join(outDir, 'board.svg'), '--layers', 'F.Cu,B.Cu,Edge.Cuts', filePath];
  try {
    await runKicad(args);
  } catch (err) {
    if (err instanceof KicadCliMissingError) throw err;
    throw err;
  }
  return outDir;
}
