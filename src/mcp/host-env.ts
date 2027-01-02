/**
 * Environment hygiene for `copperhead mcp` when a host's configuration dialog,
 * rather than the user's shell, supplies settings (design D7).
 *
 * Two host behaviors make the raw environment untrustworthy:
 *
 * - An MCP host passes an unset `${VAR}` reference through as literal text. A
 *   literal `${user_config.openai_api_key}` is a non-empty string, so copperhead
 *   would read it as a real key, pick OpenAI, and fail on authentication — or
 *   count it as a second credential and refuse as ambiguous. Such a value means
 *   "not configured" and is deleted.
 * - A plugin option the user leaves empty arrives as an empty string. Mapping it
 *   straight onto `ANTHROPIC_API_KEY` would set that to "" and hide the key the
 *   user already exported. So hosts pass options under `COPPERHEAD_HOST_*`, and
 *   only a non-empty one overrides its standard variable.
 *
 * This runs once, at `mcp` startup, before any config is loaded. The CLI's
 * other commands never call it.
 */

/** Host-supplied names and the standard variables they override. */
export const HOST_OVERRIDES: readonly (readonly [host: string, standard: string])[] = [
  ['COPPERHEAD_HOST_MODEL', 'COPPERHEAD_MODEL'],
  ['COPPERHEAD_HOST_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
  ['COPPERHEAD_HOST_OPENAI_API_KEY', 'OPENAI_API_KEY'],
];

/** A value that is nothing but one unexpanded `${…}` reference. */
const PLACEHOLDER = /^\$\{[^{}]*\}$/;

export function isUnexpandedPlaceholder(value: string | undefined): boolean {
  return value !== undefined && PLACEHOLDER.test(value.trim());
}

export interface HostEnvReport {
  /** Variables deleted because they held only an unexpanded placeholder. */
  scrubbed: string[];
  /** Standard variables a host-supplied value set. */
  promoted: string[];
}

/** Normalize `env` in place. Returns names only — never a value. */
export function normalizeHostEnv(env: NodeJS.ProcessEnv = process.env): HostEnvReport {
  const report: HostEnvReport = { scrubbed: [], promoted: [] };
  for (const [name, value] of Object.entries(env)) {
    if (isUnexpandedPlaceholder(value)) {
      delete env[name];
      report.scrubbed.push(name);
    }
  }
  for (const [host, standard] of HOST_OVERRIDES) {
    const value = env[host]?.trim();
    // Deleted either way, so a host copy of a key is never a second place a
    // secret sits in this process's environment.
    delete env[host];
    if (!value) continue;
    env[standard] = value;
    report.promoted.push(standard);
  }
  return report;
}

/**
 * The repo `copperhead mcp` serves when no `--repo` was given: the host's
 * project directory when it set one, else the working directory.
 */
export function defaultMcpRepo(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const projectDir = env.CLAUDE_PROJECT_DIR?.trim();
  if (projectDir && !isUnexpandedPlaceholder(projectDir)) return projectDir;
  return cwd;
}
