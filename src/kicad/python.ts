/**
 * KiCad's own Python: where it lives beside kicad-cli, and the one job outside
 * routing that needs it, refilling zones on a KiCad whose kicad-cli cannot
 * (KiCad 9 has no `pcb drc --refill-zones --save-board`; its pcbnew module has
 * the same filler). The router finds its interpreter with the same candidates
 * (src/routing-engine/discovery.ts), so both agree on which Python is KiCad's.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { defaultFallbackBinaries, kicadCliVersion, resolveKicadCli } from './cli.js';

/** What the lookups read from the machine; injectable so tests never depend on the host. */
export interface PythonLookupEnv {
  env: NodeJS.ProcessEnv;
  exists: (p: string) => boolean;
  /** Directory listing, empty when the directory does not exist. */
  list: (dir: string) => string[];
}

const hostEnv = (): PythonLookupEnv => ({
  env: process.env,
  exists: existsSync,
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
});

/** Absolute path of the kicad-cli copperhead runs, or null when it cannot be found. */
export function kicadCliPath(env: Pick<PythonLookupEnv, 'env' | 'exists'>): string | null {
  let bin: string;
  try {
    bin = resolveKicadCli();
  } catch {
    return null;
  }
  if (path.isAbsolute(bin)) return env.exists(bin) ? bin : null;
  const exe = process.platform === 'win32' ? `${bin}.exe` : bin;
  for (const dir of (env.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (env.exists(path.join(dir, exe))) return path.join(dir, exe);
  }
  return defaultFallbackBinaries().find((c) => env.exists(c)) ?? null;
}

/** Interpreters to try, most specific first: COPPERHEAD_KICAD_PYTHON alone, else the one KiCad bundles, then `python3`. */
export function kicadPythonCandidates(env: PythonLookupEnv, kicadCli: string | null): string[] {
  const out: string[] = [];
  const override = env.env.COPPERHEAD_KICAD_PYTHON?.trim();
  if (override) return [override];
  if (kicadCli) {
    const dir = path.dirname(kicadCli);
    // macOS: KiCad.app/Contents/MacOS/kicad-cli -> Contents/Frameworks/Python.framework/Versions/<v>/bin/python3
    const versions = path.join(dir, '..', 'Frameworks', 'Python.framework', 'Versions');
    const byVersion = env
      .list(versions)
      .filter((v) => /^\d+(\.\d+)*$/.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of byVersion) out.push(path.join(versions, v, 'bin', 'python3'));
    // Windows: <KiCad>/bin/kicad-cli.exe beside <KiCad>/bin/python.exe
    out.push(path.join(dir, process.platform === 'win32' ? 'python.exe' : 'python3'));
  }
  out.push('python3');
  return [...new Set(out)].filter((p) => !path.isAbsolute(p) || env.exists(p));
}

/** `X.Y` of a version string (`10.0.8`, `10.0.8-1`, `kicad-cli 10.0.8`), or null. */
export const majorMinor = (v: string): string | null => /(\d+)\.(\d+)/.exec(v)?.slice(1, 3).join('.') ?? null;

/** The zone refill script: beside this module (run from src/), or under src/ when running from dist/. */
export function refillScriptPath(exists: (p: string) => boolean = existsSync): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'refill-zones.py'), path.join(here, '..', '..', 'src', 'kicad', 'refill-zones.py')];
  return candidates.find((c) => exists(c)) ?? candidates[0]!;
}

/** The last stdout line that parses as a JSON object: the script's reply. */
function reply(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // not the reply line
    }
  }
  return null;
}

const PROBE_TIMEOUT_MS = 60_000;
const REFILL_TIMEOUT_MS = 10 * 60_000;

let cachedRefillPython: { key: string; python: Promise<string | null> } | undefined;

/** Clear the cached interpreter (tests, and after COPPERHEAD_KICAD_CLI or COPPERHEAD_KICAD_PYTHON changes). */
export function resetKicadPythonCache(): void {
  cachedRefillPython = undefined;
}

/**
 * The first interpreter whose pcbnew imports and is the same KiCad release as
 * kicad-cli (a distribution's python3-pcbnew can lag the kicad-cli on PATH),
 * or null, also when kicad-cli's version cannot be read: the refill's DRC runs
 * on that kicad-cli, so an unknown one is not a match. kicad-cli's version is
 * read only once a pcbnew is found, so a machine without one runs no kicad-cli
 * here. Cached per process, for the
 * same kicad-cli, PATH and COPPERHEAD_KICAD_PYTHON.
 */
export function refillPython(env: PythonLookupEnv = hostEnv()): Promise<string | null> {
  const key = JSON.stringify([env.env.COPPERHEAD_KICAD_CLI, env.env.COPPERHEAD_KICAD_PYTHON, env.env.PATH]);
  if (cachedRefillPython?.key === key) return cachedRefillPython.python;
  const python = (async () => {
    const script = refillScriptPath(env.exists);
    let cliVersion: string | null | undefined;
    for (const py of kicadPythonCandidates(env, kicadCliPath(env))) {
      const res = await execa(py, ['-I', script, '--version'], { reject: false, timeout: PROBE_TIMEOUT_MS }).catch(() => null);
      const r = res && res.exitCode === 0 ? reply(String(res.stdout ?? '')) : null;
      if (!r?.ok || typeof r.version !== 'string') continue;
      cliVersion ??= await kicadCliVersion().then(majorMinor, () => null);
      if (!cliVersion) return null;
      if (majorMinor(r.version) !== cliVersion) continue;
      return py;
    }
    return null;
  })();
  cachedRefillPython = { key, python };
  return python;
}

/**
 * Refill every zone of the board at `scratchPath` with KiCad's Python and save
 * it over itself. Like kicad-cli's `--save-board` it rewrites the whole file,
 * so it is for a scratch copy only. Throws with the script's error.
 */
export async function refillWithPython(python: string, scratchPath: string): Promise<void> {
  const res = await execa(python, ['-I', refillScriptPath(), scratchPath], { reject: false, timeout: REFILL_TIMEOUT_MS });
  const r = reply(String(res.stdout ?? ''));
  if (res.exitCode !== 0 || !r?.ok) {
    const why = typeof r?.error === 'string' ? r.error : String(res.stderr ?? '').trim().split('\n').pop() || `exit ${res.exitCode}`;
    throw new Error(`KiCad's Python could not refill the zones: ${why}`);
  }
}
