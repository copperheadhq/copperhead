/**
 * Freerouting, the first router adapter (add-autoroute-stage, design D0/D5).
 *
 * Freerouting is GPL-3.0 and runs only as a separate process the user
 * installed: copperhead never vendors, links or downloads it. The adapter
 * finds a Java runtime and the jar, and runs the jar headless on a DSN.
 *
 * The command line is pinned here and nowhere else. Confirmed against
 * Freerouting 2.6.0 (task 1.1): `-de` DSN in, `-do` SES out, `-mp` passes,
 * `-mt` threads, `--gui.enabled=false` headless; every run logs
 * `Freerouting v<version>`. The Java a release needs is read from the jar
 * itself (its class-file version), not assumed: 2.6.0 needs Java 25.
 */
import os from 'node:os';
import path from 'node:path';
import type { AdapterAvailability, AdapterRun, AdapterRunOptions, MissingPiece, RouterAdapter, RouterEnv } from '../types.js';

/** The oldest Java any Freerouting 2.x runs on; a given jar may need newer (2.6.0 needs 25). */
export const FREEROUTING_MIN_JAVA = 21;

/** How to install the Java a Freerouting jar needs. */
export const javaHint = (version = FREEROUTING_MIN_JAVA): string =>
  `install a Java runtime, version ${version} or later (for example Eclipse Temurin from adoptium.net, ` +
  'or your package manager), and make sure `java` is on PATH or JAVA_HOME points at it';
export const JAVA_HINT = javaHint();

export const FREEROUTING_HINT =
  'download the Freerouting jar from github.com/freerouting/freerouting/releases and point copperhead at it with ' +
  'router.freeroutingJar in .copperhead/config.json or the COPPERHEAD_FREEROUTING_JAR environment variable ' +
  '(copperhead never downloads it: Freerouting is GPL-3.0 and runs as a separate program)';

/** The `java` binary: JAVA_HOME's, else the one on PATH. */
export function javaBinary(env: RouterEnv): string {
  const home = env.env.JAVA_HOME?.trim();
  if (home) {
    // absolute, like the jar: the route runs in a scratch directory
    const bin = path.resolve(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (env.exists(bin)) return bin;
  }
  return 'java';
}

/**
 * Major version from `java -version` output (it prints to stderr):
 * `openjdk version "21.0.2"` -> 21, `java version "1.8.0_392"` -> 8.
 * Null for anything else, the macOS stub's "Unable to locate a Java Runtime" included.
 */
export function javaMajor(output: string): number | null {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(output);
  if (!m) return null;
  const first = Number(m[1]);
  return first === 1 && m[2] ? Number(m[2]) : first;
}

/**
 * The jar: router.freeroutingJar, else COPPERHEAD_FREEROUTING_JAR, made
 * absolute against the launch directory, where discovery checks and probes
 * it: the route itself runs in a scratch directory. A leading `~` is the
 * home directory, as SPEC.md writes it (`~/tools/freerouting-2.6.0.jar`): a
 * JSON config is not passed through a shell. Null when neither is set.
 */
export function jarPath(env: RouterEnv): string | null {
  const jar = env.config.freeroutingJar?.trim() || env.env.COPPERHEAD_FREEROUTING_JAR?.trim();
  if (!jar) return null;
  return path.resolve(/^~(?=$|[\\/])/.test(jar) ? path.join(os.homedir(), jar.slice(1)) : jar);
}

/** A release version from the jar's file name (`freerouting-2.1.0.jar` -> `2.1.0`), or `unknown`. */
export function versionFromJarName(jar: string): string {
  return /(\d+\.\d+(?:\.\d+)?)/.exec(path.basename(jar))?.[1] ?? 'unknown';
}

/** The version Freerouting logs on every run (`INFO   Freerouting v2.6.0 (build-date: …)`), or null. */
export function versionFromOutput(output: string): string | null {
  return /\bFreerouting v(\d+(?:\.\d+)+\S*)/.exec(output)?.[1] ?? null;
}

/**
 * The Java a jar needs when this Java is too old for it, from the JVM's
 * `UnsupportedClassVersionError … (class file version 69.0)`: class-file
 * version N is Java N - 44. Null when the jar loaded.
 */
export function javaNeeded(output: string): number | null {
  if (!/UnsupportedClassVersionError/.test(output)) return null;
  const v = /class file version (\d+)/.exec(output);
  return v ? Number(v[1]) - 44 : null;
}

/** JVM flags for every Freerouting run: no display. */
const HEADLESS = ['-Djava.awt.headless=true'];

/**
 * Freerouting settings for every run. Freerouting 2.6 defaults to
 * `profile.allow_telemetry: true` and analytics on, which would send usage
 * data over the network; the routing engine is network-free (AC-24.2), so
 * both are switched off, along with the GUI and its own log file under the
 * user's Library. Verified offline: with all network denied, 2.6.0 routes
 * the fixture board to the same session byte for byte.
 */
export const FREEROUTING_SETTINGS = [
  '--gui.enabled=false',
  '--profile.allow_telemetry=false',
  '--usage_and_diagnostic_data.disable_analytics=true',
  '--logging.file.enabled=false',
  // neck-down narrows a track below its class width where it enters a
  // fine-pitch pad, and below the board's minimum width (picopd: 36 tracks
  // at 0.10 to 0.15 mm under a 0.2 mm minimum); copperhead's DRC refuses those
  '--router.automatic_neckdown=false',
  // when the passes stall, 2.6 retries the whole route with six fallback
  // strategies, about as long again each, and one of them necks tracks down
  // to 0.15 mm whatever the board allows; on a four-layer logger they took the
  // run past the 30-minute cap and routed one connection more
  '--router.autorouter.fallback_strategies=none',
  // the optimizer stage (pull-tight, via removal) ran 13 minutes for two
  // passes on that board, removed no via and routed nothing more
  '--router.optimizer.enabled=false',
];

/**
 * Headless command line: DSN in, SES out, pass limit, threads. 2.6.0 deprecates
 * `-mp`/`-mt` in favour of the settings below, which it also accepts.
 */
export function freeroutingArgs(jar: string, dsn: string, ses: string, opts: Pick<AdapterRunOptions, 'threads' | 'maxPasses'>): string[] {
  return [
    ...HEADLESS,
    '-jar',
    jar,
    ...FREEROUTING_SETTINGS,
    `--router.autorouter.max_passes=${opts.maxPasses}`,
    `--router.max_threads=${opts.threads}`,
    '-de',
    dsn,
    '-do',
    ses,
  ];
}

const tail = (s: string, lines = 12): string => s.trim().split(/\r?\n/).slice(-lines).join('\n');

export const freerouting: RouterAdapter = {
  name: 'freerouting',

  async discover(env: RouterEnv): Promise<AdapterAvailability> {
    const missing: MissingPiece[] = [];
    const java = javaBinary(env);
    const res = await env.run(java, ['-version'], { timeoutMs: 30_000 });
    const major = res.notFound ? null : javaMajor(`${res.stderr}\n${res.stdout}`);
    if (major === null) {
      missing.push({ what: 'java', why: 'no Java runtime was found', hint: JAVA_HINT });
    } else if (major < FREEROUTING_MIN_JAVA) {
      missing.push({ what: 'java', why: `Java ${major} was found, and Freerouting needs Java ${FREEROUTING_MIN_JAVA} or later`, hint: JAVA_HINT });
    }
    const jar = jarPath(env);
    if (!jar) {
      missing.push({ what: 'freerouting', why: 'no Freerouting jar is configured', hint: FREEROUTING_HINT });
    } else if (!env.exists(jar)) {
      missing.push({ what: 'freerouting', why: `the configured Freerouting jar (${path.basename(jar)}) does not exist`, hint: FREEROUTING_HINT });
    }
    if (missing.length) return { ok: false, missing };
    // Java and the jar are both here: ask the jar itself whether this Java runs it, and its version
    const probe = await env.run(java, [...HEADLESS, '-jar', jar!, ...FREEROUTING_SETTINGS, '-h'], { timeoutMs: 60_000 });
    const output = `${probe.stdout}\n${probe.stderr}`;
    const needed = javaNeeded(output);
    if (needed !== null) {
      return {
        ok: false,
        missing: [{ what: 'java', why: `Java ${major} was found, and ${path.basename(jar!)} needs Java ${needed} or later`, hint: javaHint(needed) }],
      };
    }
    if (probe.exitCode !== 0 || probe.timedOut) {
      return {
        ok: false,
        missing: [{ what: 'freerouting', why: `${path.basename(jar!)} did not start (${probe.timedOut ? 'timed out' : `exit ${probe.exitCode}`})`, hint: FREEROUTING_HINT }],
      };
    }
    return { ok: true, version: versionFromOutput(output) ?? versionFromJarName(jar!) };
  },

  async route(dsnPath: string, sesPath: string, opts: AdapterRunOptions, env: RouterEnv): Promise<AdapterRun> {
    const jar = jarPath(env)!;
    const res = await env.run(javaBinary(env), freeroutingArgs(jar, dsnPath, sesPath, opts), {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutSec * 1000,
    });
    const output = `${res.stdout}\n${res.stderr}`;
    const run: AdapterRun = { version: versionFromOutput(output) ?? versionFromJarName(jar), exitCode: res.exitCode, outputTail: tail(output) };
    if (res.timedOut) run.timedOut = true;
    return run;
  },
};
