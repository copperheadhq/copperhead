/**
 * Router discovery (add-autoroute-stage, design D1 and D5): is there a KiCad
 * Python that can export and import Specctra files, and can the configured
 * router adapter run? Nothing is exported or downloaded here.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultFallbackBinaries, resolveKicadCli } from '../kicad/cli.js';
import { RouteError } from './errors.js';
import { freerouting } from './adapters/freerouting.js';
import { routerEnv } from './process.js';
import { ROUTER_DEFAULTS, type KicadPython, type MissingPiece, type RouterAdapter, type RouterAvailability, type RouterConfig, type RouterEnv } from './types.js';

export const PCBNEW_HINT =
  "install KiCad 9 or later (its bundled Python carries pcbnew; on Linux, also the distribution's python3-pcbnew package), " +
  "or set COPPERHEAD_KICAD_PYTHON to the Python interpreter that ships with KiCad";

/** The adapters this build knows, by `router.engine` name. */
const ADAPTERS: Record<string, RouterAdapter> = { [freerouting.name]: freerouting };

export function adapterFor(config: RouterConfig): RouterAdapter {
  const name = config.engine ?? ROUTER_DEFAULTS.engine;
  const adapter = ADAPTERS[name];
  if (!adapter) throw new RouteError(`router.engine "${name}" is not a known router (known: ${Object.keys(ADAPTERS).join(', ')})`);
  return adapter;
}

/** The Specctra helper: beside this module (run from src/), or under src/ when running from dist/. */
export function helperPath(exists: (p: string) => boolean = () => true): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'specctra-helper.py'), path.join(here, '..', '..', 'src', 'routing-engine', 'specctra-helper.py')];
  return candidates.find((c) => exists(c)) ?? candidates[0]!;
}

/** Absolute path of the kicad-cli copperhead runs, or null when it cannot be found. */
export function kicadCliPath(env: RouterEnv): string | null {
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

/** Interpreters to try, most specific first (design D1). */
export function pythonCandidates(env: RouterEnv, kicadCli: string | null): string[] {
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

/** The first candidate whose pcbnew has Specctra support and matches kicad-cli's version, or why none does. */
export async function findKicadPython(env: RouterEnv): Promise<{ ok: true; python: KicadPython } | { ok: false; missing: MissingPiece }> {
  const cli = kicadCliPath(env);
  // bounded like every other probe: a kicad-cli stuck on a lock must not hang doctor, create and route
  const cliVersion = cli ? majorMinor((await env.run(cli, ['--version'], { timeoutMs: 30_000 })).stdout) : null;
  const helper = helperPath(env.exists);
  const tried: string[] = [];
  for (const py of pythonCandidates(env, cli)) {
    const res = await env.run(py, ['-I', helper, 'version'], { timeoutMs: 60_000 });
    if (res.notFound) continue;
    const reply = lastJson(res.stdout);
    if (res.exitCode !== 0 || !reply?.ok || typeof reply.version !== 'string') {
      tried.push(reply?.error ? String(reply.error) : 'pcbnew does not import');
      continue;
    }
    if (cliVersion && majorMinor(reply.version) !== cliVersion) {
      tried.push(`its pcbnew is KiCad ${reply.version}, but kicad-cli is KiCad ${cliVersion}`);
      continue;
    }
    return { ok: true, python: { path: py, version: reply.version } };
  }
  const why = env.env.COPPERHEAD_KICAD_PYTHON?.trim()
    ? `COPPERHEAD_KICAD_PYTHON does not run a pcbnew with Specctra export and import${tried.length ? ` (${tried[0]})` : ''}`
    : `no Python with KiCad's pcbnew module was found${tried.length ? ` (${[...new Set(tried)].join('; ')})` : ''}`;
  return { ok: false, missing: { what: 'pcbnew', why, hint: PCBNEW_HINT } };
}

/** The last line of `stdout` that parses as a JSON object (the helper's reply). */
export function lastJson(stdout: string): Record<string, unknown> | null {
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

let cached: { key: string; result: RouterAvailability } | null = null;

/** Clear the per-process discovery cache (tests, and after a config change). */
export function resetRouterDiscovery(): void {
  cached = null;
}

/**
 * Can the router run here? Checks KiCad's Python and the configured adapter
 * together, so one answer names everything missing. Cached per process for
 * the same config and environment; never throws for a missing piece.
 */
export async function discoverRouter(config: RouterConfig = {}, over: Partial<RouterEnv> = {}): Promise<RouterAvailability> {
  const env = routerEnv(config, over);
  const engine = config.engine ?? ROUTER_DEFAULTS.engine;
  const key = JSON.stringify([config, env.env.PATH, env.env.COPPERHEAD_KICAD_PYTHON, env.env.COPPERHEAD_FREEROUTING_JAR, env.env.JAVA_HOME]);
  if (cached?.key === key && !over.run) return cached.result;
  let adapter: RouterAdapter;
  try {
    adapter = over.run ? (ADAPTERS[engine] ?? adapterFor(config)) : adapterFor(config);
  } catch (e) {
    return { ok: false, engine, missing: [{ what: 'freerouting', why: (e as Error).message, hint: `set router.engine to ${Object.keys(ADAPTERS).join(' or ')}` }] };
  }
  const [py, ad] = await Promise.all([findKicadPython(env), adapter.discover(env)]);
  const missing = [...(py.ok ? [] : [py.missing]), ...(ad.ok ? [] : ad.missing)];
  const result: RouterAvailability =
    py.ok && ad.ok ? { ok: true, engine, version: ad.version, python: py.python } : { ok: false, engine, missing };
  if (!over.run) cached = { key, result };
  return result;
}
