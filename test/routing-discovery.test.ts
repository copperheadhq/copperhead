import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { discoverRouter, findKicadPython, majorMinor, pythonCandidates, resetRouterDiscovery } from '../src/routing-engine/discovery.js';
import { FREEROUTING_HINT, freerouting, freeroutingArgs, jarPath, javaMajor, javaNeeded, versionFromJarName, versionFromOutput } from '../src/routing-engine/adapters/freerouting.js';
import { RouterUnavailableError, describeMissing } from '../src/routing-engine/errors.js';
import type { ProcessResult, RouterEnv } from '../src/routing-engine/types.js';
import { resetKicadCliCache } from '../src/kicad/cli.js';

/**
 * add-autoroute-stage design D1 and D5, AC-24.6 / AC-24.7: discovery names
 * what is missing and how to install it, runs nothing it should not, and never
 * shows an absolute path. Every process is stubbed: no KiCad, Java or router needed.
 */

const APP = '/Applications/KiCad/KiCad.app/Contents';
const CLI = `${APP}/MacOS/kicad-cli`;
const PY = `${APP}/Frameworks/Python.framework/Versions/3.9/bin/python3`;
const JAR = '/opt/tools/freerouting-2.1.0.jar';

interface Machine {
  files: string[];
  java?: string | null; // `java -version` output, null = not installed
  jarRun?: { exitCode: number; out: string }; // what `java -jar <jar> -h` prints
  pcbnew?: string | null; // pcbnew version the KiCad python reports, null = no pcbnew
  cli?: string;
  env?: NodeJS.ProcessEnv;
  config?: RouterEnv['config'];
}

function stub(m: Machine): { over: Partial<RouterEnv>; calls: string[]; timeouts: Record<string, number | undefined> } {
  const calls: string[] = [];
  const timeouts: Record<string, number | undefined> = {};
  const files = new Set(m.files);
  const run = async (file: string, args: string[], opts?: { timeoutMs?: number }): Promise<ProcessResult> => {
    calls.push([path.basename(file), ...args.map((a) => (a.endsWith('.py') ? 'helper' : a))].join(' '));
    timeouts[path.basename(file)] = opts?.timeoutMs;
    if (file.endsWith('kicad-cli')) return { exitCode: 0, stdout: m.cli ?? '10.0.8\n', stderr: '' };
    if (path.basename(file) === 'java') {
      if (m.java === null) return { exitCode: -1, stdout: '', stderr: '', notFound: true };
      if (args.includes('-jar')) {
        const r = m.jarRun ?? { exitCode: 0, out: '2026-12-02 03:26:36.048 INFO   Freerouting v2.6.0 (build-date: 2026-11-25)' };
        return { exitCode: r.exitCode, stdout: r.out, stderr: '' };
      }
      return { exitCode: m.java?.includes('Unable to locate') ? 1 : 0, stdout: '', stderr: m.java ?? 'openjdk version "21.0.2" 2024-01-16' };
    }
    if (file === PY || file === 'python3') {
      if (file === 'python3' || m.pcbnew === null) return { exitCode: 3, stdout: '{"error": "pcbnew does not import: No module named pcbnew", "ok": false}\n', stderr: '' };
      return { exitCode: 0, stdout: `{"ok": true, "version": "${m.pcbnew ?? '10.0.8'}"}\n`, stderr: '' };
    }
    return { exitCode: -1, stdout: '', stderr: '', notFound: true };
  };
  const over: Partial<RouterEnv> = {
    env: { PATH: `${APP}/MacOS:/usr/bin`, ...m.env },
    config: m.config ?? {},
    run,
    exists: (p) => files.has(p) || p.endsWith('specctra-helper.py'),
    list: (dir) => (path.normalize(dir) === path.normalize(`${APP}/Frameworks/Python.framework/Versions`) ? ['3.9', 'Current'] : []),
  };
  return { over, calls, timeouts };
}

const fullMachine: Machine = { files: [CLI, PY, JAR], config: { freeroutingJar: JAR } };

afterEach(() => {
  resetRouterDiscovery();
  resetKicadCliCache();
});

describe('KiCad Python discovery (design D1)', () => {
  it("finds KiCad's bundled Python next to kicad-cli on macOS", async () => {
    const { over } = stub(fullMachine);
    const r = await findKicadPython({ ...(over as RouterEnv) });
    expect(r).toEqual({ ok: true, python: { path: PY, version: '10.0.8' } });
  });

  it('COPPERHEAD_KICAD_PYTHON wins over everything else', () => {
    const { over } = stub({ ...fullMachine, env: { COPPERHEAD_KICAD_PYTHON: '/custom/python' } });
    expect(pythonCandidates(over as RouterEnv, CLI)).toEqual(['/custom/python']);
  });

  it('rejects a pcbnew from another KiCad version than kicad-cli', async () => {
    const { over } = stub({ ...fullMachine, pcbnew: '9.0.3' });
    const r = await findKicadPython(over as RouterEnv);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing.why).toContain('KiCad 9.0.3, but kicad-cli is KiCad 10.0');
  });

  it('reports pcbnew missing with an install hint', async () => {
    const { over } = stub({ ...fullMachine, pcbnew: null });
    const r = await findKicadPython(over as RouterEnv);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.missing.what).toBe('pcbnew');
      expect(r.missing.hint).toMatch(/KiCad 9 or later.*COPPERHEAD_KICAD_PYTHON/);
    }
  });

  it('majorMinor reads the versions KiCad prints', () => {
    expect(majorMinor('10.0.8')).toBe('10.0');
    expect(majorMinor('10.0.8-1')).toBe('10.0');
    expect(majorMinor('nothing')).toBeNull();
  });
});

describe('Freerouting adapter discovery (design D5)', () => {
  it('reads Java major versions, old and new, and rejects the macOS stub', () => {
    expect(javaMajor('openjdk version "21.0.2" 2024-01-16')).toBe(21);
    expect(javaMajor('java version "1.8.0_392"')).toBe(8);
    expect(javaMajor('The operation couldn’t be completed. Unable to locate a Java Runtime.')).toBeNull();
  });

  it('version from the jar name, and a headless command line with the pinned settings', () => {
    expect(versionFromJarName(JAR)).toBe('2.1.0');
    expect(versionFromJarName('/x/router.jar')).toBe('unknown');
    expect(freeroutingArgs('fr.jar', 'b.dsn', 'b.ses', { threads: 1, maxPasses: 20 })).toEqual([
      '-Djava.awt.headless=true', '-jar', 'fr.jar',
      '--gui.enabled=false', '--profile.allow_telemetry=false', '--usage_and_diagnostic_data.disable_analytics=true', '--logging.file.enabled=false',
      '--router.automatic_neckdown=false', '--router.autorouter.fallback_strategies=none', '--router.optimizer.enabled=false',
      '--router.autorouter.max_passes=20', '--router.max_threads=1',
      '-de', 'b.dsn', '-do', 'b.ses',
    ]);
  });
});

describe('Freerouting jar path', () => {
  const at = (jar: string, over: Partial<RouterEnv> = {}): string | null =>
    jarPath({ config: { freeroutingJar: jar }, env: {}, exists: () => true, list: () => [], run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), ...over });

  it('expands a leading ~ to the home directory, as SPEC.md shows it (~/tools/freerouting-2.6.0.jar)', () => {
    expect(at('~/tools/freerouting-2.6.0.jar')).toBe(path.join(os.homedir(), 'tools', 'freerouting-2.6.0.jar'));
    expect(at('~')).toBe(os.homedir());
    expect(jarPath({ config: {}, env: { COPPERHEAD_FREEROUTING_JAR: '~/fr.jar' }, exists: () => true, list: () => [], run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) })).toBe(
      path.join(os.homedir(), 'fr.jar'),
    );
  });

  it('leaves other ~ forms to resolve against the launch directory', () => {
    expect(at('~other/fr.jar')).toBe(path.resolve('~other/fr.jar'));
    expect(at('tools/~/fr.jar')).toBe(path.resolve('tools/~/fr.jar'));
  });
});

describe('Freerouting adapter run (design D3)', () => {
  it('starts a relative jar by its absolute path, since the route runs in a scratch directory (review #545, finding 2)', async () => {
    const seen: { file: string; args: string[]; cwd?: string }[] = [];
    const env: RouterEnv = {
      config: { freeroutingJar: 'tools/freerouting-2.6.0.jar' },
      env: { JAVA_HOME: 'jdk' },
      exists: () => true,
      list: () => [],
      run: async (file, args, opts) => {
        seen.push({ file, args, cwd: opts?.cwd });
        return { exitCode: 0, stdout: 'INFO   Freerouting v2.6.0 (build-date: 2026-11-25)', stderr: '' };
      },
    };
    const run = await freerouting.route('/scratch/b.dsn', '/scratch/b.ses', { threads: 1, maxPasses: 20, timeoutSec: 600, cwd: '/scratch' }, env);
    expect(run.version).toBe('2.6.0');
    const { file, args, cwd } = seen[0]!;
    expect(cwd).toBe('/scratch');
    expect(args[args.indexOf('-jar') + 1]).toBe(path.resolve('tools/freerouting-2.6.0.jar'));
    expect(path.isAbsolute(file)).toBe(true);
    expect(file).toBe(path.resolve('jdk', 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
  });
});

describe('discoverRouter (AC-24.6, AC-24.7)', () => {
  it('bounds every probe, kicad-cli included (review #545, finding 6)', async () => {
    const { over, timeouts } = stub(fullMachine);
    await discoverRouter(fullMachine.config, over);
    expect(timeouts['kicad-cli']).toBe(30_000);
    for (const [program, ms] of Object.entries(timeouts)) expect(ms, program).toBeGreaterThan(0);
  });

  it('is available when KiCad Python, Java and the jar are all here', async () => {
    const { over } = stub(fullMachine);
    expect(await discoverRouter(fullMachine.config, over)).toEqual({ ok: true, engine: 'freerouting', version: '2.6.0', python: { path: PY, version: '10.0.8' } });
  });

  it('no Java runtime: names Java and the version it needs (AC-24.6)', async () => {
    const { over, calls } = stub({ ...fullMachine, java: null });
    const r = await discoverRouter(fullMachine.config, over);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing.map((m) => m.what)).toEqual(['java']);
    expect(r.missing[0]!.hint).toContain('version 21 or later');
    // nothing was exported: only version probes ran
    expect(calls.some((c) => / export /.test(c) || c.includes('-de'))).toBe(false);
  });

  it("the macOS stub counts as no Java, and Java 17 is too old", async () => {
    const stubbed = await discoverRouter(fullMachine.config, stub({ ...fullMachine, java: 'The operation couldn’t be completed. Unable to locate a Java Runtime.' }).over);
    expect(!stubbed.ok && stubbed.missing[0]!.why).toBe('no Java runtime was found');
    const old = await discoverRouter(fullMachine.config, stub({ ...fullMachine, java: 'openjdk version "17.0.9"' }).over);
    expect(!old.ok && old.missing[0]!.why).toContain('Java 17 was found');
  });

  it('no jar configured: names router.freeroutingJar and COPPERHEAD_FREEROUTING_JAR (AC-24.7)', async () => {
    const { over } = stub({ ...fullMachine, config: {} });
    const r = await discoverRouter({}, over);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing).toEqual([{ what: 'freerouting', why: 'no Freerouting jar is configured', hint: FREEROUTING_HINT }]);
    expect(FREEROUTING_HINT).toContain('router.freeroutingJar');
    expect(FREEROUTING_HINT).toContain('COPPERHEAD_FREEROUTING_JAR');
    expect(FREEROUTING_HINT).toContain('never downloads');
  });

  it('the environment variable finds the jar too', async () => {
    const { over } = stub({ ...fullMachine, config: {}, env: { COPPERHEAD_FREEROUTING_JAR: JAR } });
    expect((await discoverRouter({}, over)).ok).toBe(true);
  });

  it('names every missing piece at once, and no message holds an absolute path', async () => {
    const { over } = stub({ files: [CLI, PY], java: null, pcbnew: null, config: { freeroutingJar: JAR } });
    const r = await discoverRouter({ freeroutingJar: JAR }, over);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing.map((m) => m.what)).toEqual(['pcbnew', 'java', 'freerouting']);
    const message = new RouterUnavailableError(r.missing).message;
    expect(message).toBe(describeMissing(r.missing));
    expect(message).toMatch(/^router unavailable: /);
    expect(message).toContain('freerouting-2.1.0.jar');
    expect(message).not.toMatch(/\/opt\/|\/Applications\/|[A-Z]:\\/);
  });

  it('an unknown router.engine is reported, not thrown', async () => {
    const { over } = stub(fullMachine);
    const r = await discoverRouter({ engine: 'quantum' }, over);
    expect(!r.ok && r.missing[0]!.why).toContain('router.engine "quantum" is not a known router');
  });
});

describe('the jar says what it needs (task 1.1: Freerouting 2.6.0 needs Java 25)', () => {
  const tooOld =
    'Error: LinkageError occurred while loading main class app.freerouting.Freerouting\n\tjava.lang.UnsupportedClassVersionError: app/freerouting/Freerouting has been compiled by a more recent version of the Java Runtime (class file version 69.0), this version of the Java Runtime only recognizes class file versions up to 65.0';

  it('reads the version Freerouting logs and the Java a jar needs', () => {
    expect(versionFromOutput('2026-12-02 03:26:36.048 INFO   Freerouting v2.6.0 (build-date: 2026-11-25)')).toBe('2.6.0');
    expect(versionFromOutput('nothing here')).toBeNull();
    expect(javaNeeded(tooOld)).toBe(25);
    expect(javaNeeded('Freerouting v2.6.0')).toBeNull();
  });

  it('Java 21 with a jar built for 25 is reported as Java too old, with the right version in the hint', async () => {
    const { over } = stub({ ...fullMachine, jarRun: { exitCode: 1, out: tooOld } });
    const r = await discoverRouter(fullMachine.config, over);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toMatchObject({ what: 'java', why: 'Java 21 was found, and freerouting-2.1.0.jar needs Java 25 or later' });
    expect(r.missing[0]!.hint).toContain('version 25 or later');
  });

  it('a jar that does not start is reported as the router missing', async () => {
    const { over } = stub({ ...fullMachine, jarRun: { exitCode: 1, out: 'Error: Invalid or corrupt jarfile' } });
    const r = await discoverRouter(fullMachine.config, over);
    expect(!r.ok && r.missing[0]).toMatchObject({ what: 'freerouting', why: 'freerouting-2.1.0.jar did not start (exit 1)' });
  });
});
