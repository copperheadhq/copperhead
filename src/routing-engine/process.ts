/**
 * The engine's only way out of the process: local subprocesses (KiCad's
 * Python, Java). No network. Tests replace all of it through RouterEnv.
 */
import { existsSync, readdirSync } from 'node:fs';
import { execa } from 'execa';
import type { ProcessResult, ProcessRunner, RouterConfig, RouterEnv } from './types.js';

/** Runs a program with an optional wall-clock limit; the process is killed (SIGKILL after 5 s grace) when it is exceeded. */
export const runProcess: ProcessRunner = async (file, args, opts = {}) => {
  const res = await execa(file, args, {
    reject: false,
    cwd: opts.cwd,
    env: opts.env,
    extendEnv: opts.env === undefined,
    // Node's timers hold at most 2^31 - 1 ms; a longer one fires after 1 ms
    timeout: opts.timeoutMs === undefined ? undefined : Math.min(opts.timeoutMs, 2 ** 31 - 1),
    forceKillAfterDelay: 5000,
    cleanup: true,
    stdin: 'ignore',
  });
  const notFound = (res as { code?: string }).code === 'ENOENT';
  const out: ProcessResult = {
    exitCode: res.exitCode ?? -1,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
  };
  if (notFound) out.notFound = true;
  if (res.timedOut) out.timedOut = true;
  return out;
};

/** The real environment, with `config` and any test overrides on top. */
export function routerEnv(config: RouterConfig = {}, over: Partial<RouterEnv> = {}): RouterEnv {
  return {
    env: process.env,
    config,
    run: runProcess,
    exists: existsSync,
    list: (dir) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
    ...over,
  };
}
