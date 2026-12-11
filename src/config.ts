import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Optional `legibility` block: checker thresholds and per-family severity
 * overrides (`off` disables a family). Unknown keys and invalid values are
 * ignored by the checker's own sanitizer, so a config typo cannot crash a run.
 */
export interface LegibilityUserConfig {
  thresholds?: {
    gridPitch?: number;
    minPitch?: number;
    utilization?: number;
    maxWireLength?: number;
    familyCap?: number;
  };
  severity?: Record<string, 'error' | 'advisory' | 'off'>;
  /** Scorer tuning: per-metric weights and the known-good composite floor. */
  score?: {
    weights?: Record<string, number>;
    floor?: number;
  };
}

/**
 * Optional `router` block (add-autoroute-stage): which autorouter routes the
 * layout-draft board and how. Every key is optional; invalid values are
 * dropped, so the engine's defaults apply (design D9).
 */
export interface RouterUserConfig {
  /** Router adapter: `freerouting`. */
  engine?: string;
  /** The Freerouting jar (or COPPERHEAD_FREEROUTING_JAR). copperhead never downloads it. */
  freeroutingJar?: string;
  threads?: number;
  maxPasses?: number;
  timeoutSec?: number;
  /** Stitch ground pours across layers with a grid of vias (default true). */
  groundVias?: boolean;
  /** The ground-via grid's pitch in mm (default: from the board's area, 2 to 5 mm). */
  groundViaPitchMm?: number;
  /** Route power nets in the Default class wider than its width (default true). */
  powerWidths?: boolean;
}

/** Keep only the well-formed `router` keys. */
export function sanitizeRouterConfig(raw: unknown): RouterUserConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const count = (v: unknown): number | undefined => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : undefined);
  const out: RouterUserConfig = {
    ...(text(r.engine) ? { engine: text(r.engine)! } : {}),
    ...(text(r.freeroutingJar) ? { freeroutingJar: text(r.freeroutingJar)! } : {}),
    ...(count(r.threads) ? { threads: count(r.threads)! } : {}),
    ...(count(r.maxPasses) ? { maxPasses: count(r.maxPasses)! } : {}),
    ...(typeof r.timeoutSec === 'number' && r.timeoutSec > 0 ? { timeoutSec: r.timeoutSec } : {}),
    ...(typeof r.groundVias === 'boolean' ? { groundVias: r.groundVias } : {}),
    ...(typeof r.powerWidths === 'boolean' ? { powerWidths: r.powerWidths } : {}),
    ...(typeof r.groundViaPitchMm === 'number' && r.groundViaPitchMm >= 0.5 && r.groundViaPitchMm <= 50 ? { groundViaPitchMm: r.groundViaPitchMm } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

export interface CopperheadConfig {
  schematic: string | null;
  board: string | null;
  /** The layout-draft board router (add-autoroute-stage). */
  router?: RouterUserConfig;
  /** Schematic legibility checker thresholds and severity overrides. */
  legibility?: LegibilityUserConfig;
  docs: string;
  model: string | null;
  maxTurns: number;
  /** Per-stage overrides for the create pipeline, keyed by stage name. */
  stageMaxTurns?: Record<string, number>;
  maxRepairCycles: number;
  budgets: Record<string, number>;
  /** Per-turn inactivity watchdog (ms). A provider turn that goes this long
   * without a response or any streamed progress is treated as hung: aborted and
   * retried, so a hung call can't stall the run forever. A streaming provider
   * restarts it on every progress event, so a long turn that keeps producing
   * output is not killed; a provider that reports no progress gets it as a
   * whole-turn deadline. <=0 disables it. */
  turnTimeoutMs: number;
  /** Hard cap (ms) on one provider turn that is producing output, however much
   * progress it reports. A turn that hits it is too large, not hung, so it fails
   * without a retry: resending the identical request would only run into the cap
   * again. It is never shorter than turnTimeoutMs, and a turn that has reported
   * no progress is judged by turnTimeoutMs alone. <=0 disables it; when unset it
   * defaults to 3600000, or to disabled when turnTimeoutMs is disabled. */
  turnMaxMs: number;
  /** How often (ms) to emit a liveness heartbeat while a provider turn is in
   * flight, so a slow large-output turn is distinguishable from a hung one
   * (5.1). Fires only after the first interval, so quick turns stay silent.
   * <=0 disables it. */
  heartbeatMs: number;
  /** How many times the create pipeline may auto-retry a stage that failed or
   * ended without meeting its contract, gated by an LLM diagnosis each time. */
  maxStageRetries: number;
  /** Cache each turn's LLM response to disk and replay it on identical inputs,
   * so retries/restarts reuse work already paid for. Default on. */
  llmCache: boolean;
  /**
   * Base URL of an OpenAI-compatible endpoint (Groq, OpenRouter, Gemini's
   * compat endpoint, a local Ollama). Consulted only by the `compat`
   * route (design D2), so a stray value never redirects a plain `gpt-5` run.
   */
  baseURL?: string;
  /**
   * Name of the environment variable holding the compat endpoint's key, e.g.
   * `GROQ_API_KEY`. The *name*, never the key itself: credentials stay in the
   * environment (AC-4.1).
   */
  apiKeyEnv?: string;
  /**
   * Which OpenAI API the `compat` route speaks: `chat` (Chat Completions, the
   * default) or `responses`. Some reasoning models accept function tools only
   * on the Responses API (Azure OpenAI's gpt-6-astra, for one). Checked where
   * a compat run uses it (makeProvider, doctor), so a stray value never stops
   * a run on another route.
   */
  compatApi?: string;
  /** Content hashes of generated docs, for init idempotency (AC-1.4). */
  generatedHashes?: Record<string, string>;
  /**
   * How the repo was bootstrapped. `"create"` marks a Mode A pipeline repo
   * (fab gate requires DEVPLAN.md). Written by `copperhead create`; absent on
   * init-only / hand-maintained repos.
   */
  origin?: 'create' | 'init';
  /**
   * Lifecycle hooks: commands to run on agent lifecycle events.
   * Spec-gated: hooks only observe and cannot influence the agent's behavior.
   * Keys: turnStart, turnEnd, waitingForInput, sessionEnd.
   * Values: shell command strings to execute.
   */
  hooks?: HooksUserConfig;
}

/**
 * Lifecycle hooks configuration. Hooks run outside the agent's tool set,
 * non-blocking with a short timeout, and failures are ignored.
 */
export interface HooksUserConfig {
  /** Fired when the agent begins working on a request. */
  turnStart?: string;
  /** Fired when the agent finishes and returns to the prompt. Context env vars: HOOK_VERIFY_OUTCOME (passed|failed|skipped). */
  turnEnd?: string;
  /** Fired when the agent is paused waiting for user input. */
  waitingForInput?: string;
  /** Fired when the shell exits. */
  sessionEnd?: string;
}

/** Keep only well-formed hook keys (non-empty strings). */
export function sanitizeHooksConfig(raw: unknown): HooksUserConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const out: HooksUserConfig = {
    ...(text(r.turnStart) ? { turnStart: text(r.turnStart)! } : {}),
    ...(text(r.turnEnd) ? { turnEnd: text(r.turnEnd)! } : {}),
    ...(text(r.waitingForInput) ? { waitingForInput: text(r.waitingForInput)! } : {}),
    ...(text(r.sessionEnd) ? { sessionEnd: text(r.sessionEnd)! } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

export const CONFIG_DIR = '.copperhead';

export const DEFAULTS: Omit<CopperheadConfig, 'schematic' | 'board'> = {
  docs: 'docs/',
  model: null,
  maxTurns: 40,
  maxRepairCycles: 5,
  budgets: {},
  // 10 min without a response or progress. A single large capture turn (a full
  // lib_symbols + instances edit, ~40k output tokens) on the claude-code
  // provider legitimately runs several minutes; the old 5-min whole-turn
  // deadline killed those mid-flight. Some turns run past 10 min too, so the
  // deadline restarts on every streamed progress event: it bounds a silent
  // stretch, not the turn's length. A provider that cannot stream still gets it
  // as a whole-turn deadline, so no turn that finished in time before times out now.
  turnTimeoutMs: 600000,
  // 60 min: the backstop for a turn that keeps streaming. Far past the largest
  // observed turns, while a runaway generation still ends in bounded time.
  turnMaxMs: 3600000,
  // 30s: within one interval an operator knows a turn is alive, and a full
  // 10-min turn emits ~20 lines — enough to distinguish slow from hung without
  // flooding the log. Quick turns (< 30s) emit nothing.
  heartbeatMs: 30000,
  maxStageRetries: 2,
  llmCache: true,
};

export function configPath(repoRoot: string): string {
  return path.join(repoRoot, CONFIG_DIR, 'config.json');
}

/** User-level config path (for hooks that shouldn't be committed to each repo). */
export function userConfigPath(): string {
  return path.join(os.homedir(), '.copperhead', 'config.json');
}

/**
 * A config path with forward slashes. `init` on Windows used to write
 * `hardware\board.kicad_sch`; on Linux or macOS that names no file, so every
 * gate skipped the design. Windows reads forward slashes too.
 */
function portablePath(p: string | null | undefined): string | null {
  return typeof p === 'string' ? p.replace(/\\/g, '/') : null;
}

export async function loadConfig(repoRoot: string): Promise<CopperheadConfig> {
  const p = configPath(repoRoot);
  if (!existsSync(p)) {
    return { schematic: null, board: null, ...DEFAULTS };
  }
  const raw = JSON.parse(await readFile(p, 'utf8')) as Partial<CopperheadConfig>;
  // A zero/negative/non-integer stage budget would exhaust the stage on turn 0;
  // drop such entries rather than let a config typo stall the pipeline.
  const stageMaxTurns = Object.fromEntries(
    Object.entries(raw.stageMaxTurns ?? {}).filter(([, v]) => Number.isInteger(v) && v > 0),
  );
  return {
    schematic: portablePath(raw.schematic),
    board: portablePath(raw.board),
    docs: raw.docs ?? DEFAULTS.docs,
    model: raw.model ?? null,
    maxTurns: raw.maxTurns ?? DEFAULTS.maxTurns,
    ...(Object.keys(stageMaxTurns).length ? { stageMaxTurns } : {}),
    maxRepairCycles: raw.maxRepairCycles ?? DEFAULTS.maxRepairCycles,
    budgets: raw.budgets ?? {},
    turnTimeoutMs: typeof raw.turnTimeoutMs === 'number' ? raw.turnTimeoutMs : DEFAULTS.turnTimeoutMs,
    // A repo that switched the turn watchdog off gets no default cap either:
    // before the cap existed that meant no deadline at all, and a default must
    // not quietly bring one back. An explicit turnMaxMs still applies.
    turnMaxMs:
      typeof raw.turnMaxMs === 'number'
        ? raw.turnMaxMs
        : typeof raw.turnTimeoutMs === 'number' && raw.turnTimeoutMs <= 0
          ? 0
          : DEFAULTS.turnMaxMs,
    heartbeatMs: typeof raw.heartbeatMs === 'number' ? raw.heartbeatMs : DEFAULTS.heartbeatMs,
    maxStageRetries:
      Number.isInteger(raw.maxStageRetries) && (raw.maxStageRetries as number) >= 0
        ? (raw.maxStageRetries as number)
        : DEFAULTS.maxStageRetries,
    llmCache: raw.llmCache !== false,
    ...(typeof raw.baseURL === 'string' && raw.baseURL.trim() ? { baseURL: raw.baseURL.trim() } : {}),
    ...(typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() ? { apiKeyEnv: raw.apiKeyEnv.trim() } : {}),
    ...(typeof raw.compatApi === 'string' && raw.compatApi.trim() ? { compatApi: raw.compatApi.trim() } : {}),
    ...(raw.generatedHashes ? { generatedHashes: raw.generatedHashes } : {}),
    ...(raw.origin === 'create' || raw.origin === 'init' ? { origin: raw.origin } : {}),
    ...(raw.legibility && typeof raw.legibility === 'object' ? { legibility: raw.legibility } : {}),
    ...(sanitizeRouterConfig(raw.router) ? { router: sanitizeRouterConfig(raw.router)! } : {}),
    ...(sanitizeHooksConfig(raw.hooks) ? { hooks: sanitizeHooksConfig(raw.hooks)! } : {}),
  };
}

// REPLACE loadConfig with merged hooks logic
export async function loadConfigWithHooks(repoRoot: string): Promise<CopperheadConfig> {
  const p = configPath(repoRoot);
  let raw: Partial<CopperheadConfig> = {};
  if (existsSync(p)) {
    raw = JSON.parse(await readFile(p, 'utf8')) as Partial<CopperheadConfig>;
  }

  const userPath = userConfigPath();
  let userRaw: Partial<CopperheadConfig> = {};
  if (existsSync(userPath)) {
    try { userRaw = JSON.parse(await readFile(userPath, 'utf8')); } catch { /* ignore */ }
  }

  const stageMaxTurns = Object.fromEntries(
    Object.entries(raw.stageMaxTurns ?? {}).filter(([, v]) => Number.isInteger(v) && v > 0),
  );

  const repoHooks = sanitizeHooksConfig(raw.hooks);
  const userHooks = sanitizeHooksConfig(userRaw.hooks);
  const mergedHooks = userHooks ?? repoHooks;

  return {
    schematic: portablePath(raw.schematic),
    board: portablePath(raw.board),
    docs: raw.docs ?? DEFAULTS.docs,
    model: raw.model ?? null,
    maxTurns: raw.maxTurns ?? DEFAULTS.maxTurns,
    ...(Object.keys(stageMaxTurns).length ? { stageMaxTurns } : {}),
    maxRepairCycles: raw.maxRepairCycles ?? DEFAULTS.maxRepairCycles,
    budgets: raw.budgets ?? {},
    turnTimeoutMs: typeof raw.turnTimeoutMs === 'number' ? raw.turnTimeoutMs : DEFAULTS.turnTimeoutMs,
    turnMaxMs: typeof raw.turnMaxMs === 'number' ? raw.turnMaxMs : typeof raw.turnTimeoutMs === 'number' && raw.turnTimeoutMs <= 0 ? 0 : DEFAULTS.turnMaxMs,
    heartbeatMs: typeof raw.heartbeatMs === 'number' ? raw.heartbeatMs : DEFAULTS.heartbeatMs,
    maxStageRetries: Number.isInteger(raw.maxStageRetries) && raw.maxStageRetries! >= 0 ? raw.maxStageRetries! : DEFAULTS.maxStageRetries,
    llmCache: raw.llmCache !== false,
    ...(raw.baseURL?.trim() ? { baseURL: raw.baseURL.trim() } : {}),
    ...(raw.apiKeyEnv?.trim() ? { apiKeyEnv: raw.apiKeyEnv.trim() } : {}),
    ...(raw.compatApi?.trim() ? { compatApi: raw.compatApi.trim() } : {}),
    ...(raw.generatedHashes ? { generatedHashes: raw.generatedHashes } : {}),
    ...(raw.origin === 'create' || raw.origin === 'init' ? { origin: raw.origin } : {}),
    ...(raw.legibility && typeof raw.legibility === 'object' ? { legibility: raw.legibility } : {}),
    ...(sanitizeRouterConfig(raw.router) ? { router: sanitizeRouterConfig(raw.router)! } : {}),
    ...(mergedHooks ? { hooks: mergedHooks } : {}),
  };
}

/** Which level of the model-selection precedence chain won. */
export type ModelSource = 'flag' | 'env' | 'config' | 'openai-key' | 'anthropic-key' | 'picker';

export interface ResolvedModel {
  model: string;
  source: ModelSource;
}

/**
 * Model selection precedence: flag > COPPERHEAD_MODEL > config > available key.
 * The winning source is returned alongside the model so run metadata can
 * record why a run used the model it did (AC-8.1/8.2).
 *
 * Accepted values (same set for `--model`, COPPERHEAD_MODEL, and `model` in
 * .copperhead/config.json):
 *
 * - `cursor`          : the Cursor Agent CLI using saved login (`agent login`).
 * - `cursor:<id>`     : the same provider on a specific model id.
 * - `claude-code`     : the Claude Code saved-login provider on its default
 *                       model. Needs NO API key — it reuses the logged-in Claude
 *                       Code CLI / CLAUDE_CODE_OAUTH_TOKEN via the Agent SDK.
 * - `claude-code:<id>`: the same provider on a specific model id.
 * - `claude`  : the Anthropic API provider on its default model.
 * - `claude-*`: any Anthropic API model id, passed through verbatim, e.g.
 *               `claude-opus-4-5`. Anything starting with `claude` routes here.
 * - `codex`   : the locally installed Codex CLI using its saved ChatGPT login.
 * - `codex:*` : Codex CLI with an explicit model id, e.g. `codex:gpt-5.6`.
 * - `gpt-5`   : the OpenAI provider on its default model.
 * - anything else: sent to the OpenAI provider verbatim as a model id, e.g.
 *               `gpt-5-mini` or `o3`.
 *
 * Routing is prefix-based, not a fixed list (see makeProvider in agent/loop.ts),
 * matched top to bottom: `claude-code`/`claude-code:<id>` is checked BEFORE the
 * `claude*` prefix, so it is never captured by the Anthropic API route. A model
 * released after this build still works without a code change. The cost is that
 * a typo like `claud-sonnet-5` silently routes to OpenAI and fails there.
 * Anthropic and direct OpenAI providers require their API keys; `codex` requires
 * a locally installed and authenticated Codex CLI, and `claude-code` requires a
 * Claude Code login (CLAUDE_CODE_OAUTH_TOKEN); `cursor` requires `agent login`.
 * None of the saved-login providers need a model API key.
 */
export function resolveModel(flag: string | undefined, config: CopperheadConfig, env = process.env): ResolvedModel {
  if (flag) return { model: flag, source: 'flag' };
  if (env.COPPERHEAD_MODEL) return { model: env.COPPERHEAD_MODEL, source: 'env' };
  if (config.model) return { model: config.model, source: 'config' };
  // Auto-fallback is only safe when exactly one credential is present: guessing
  // is a convenience when there is nothing to guess wrong. With two or more
  // keys set (a common dev setup once a compat endpoint's key sits alongside
  // OPENAI_API_KEY/ANTHROPIC_API_KEY), silently favoring whichever is checked
  // first can send a request to the wrong provider with no signal — including
  // a paid one when a free key was what was actually intended. Refuse instead
  // of guessing; the compat route itself is never a fallback candidate here,
  // since it is opt-in only via an explicit `compat:` prefix (design D2).
  const available: { keyVar: string; model: string; source: ModelSource }[] = [
    ...(env.OPENAI_API_KEY ? [{ keyVar: 'OPENAI_API_KEY', model: 'gpt-5', source: 'openai-key' as const }] : []),
    ...(env.ANTHROPIC_API_KEY ? [{ keyVar: 'ANTHROPIC_API_KEY', model: 'claude', source: 'anthropic-key' as const }] : []),
  ];
  if (available.length === 1) return { model: available[0]!.model, source: available[0]!.source };
  if (available.length > 1) {
    throw new Error(
      `ambiguous: ${available.length} credentials found (${available.map((a) => a.keyVar).join(', ')}) and no model was ` +
        'selected; pass --model, set COPPERHEAD_MODEL, or set "model" in .copperhead/config.json.',
    );
  }
  throw new Error(
    'no model configured: pass --model, set COPPERHEAD_MODEL, or export an API key; see https://docs.copperhead.sh/reference/configuration/',
  );
}

/** The OpenAI API a `compat` route speaks. */
export type CompatApi = 'chat' | 'responses';
export const COMPAT_APIS: readonly CompatApi[] = ['chat', 'responses'];

/** The refusal for a compat API copperhead does not speak, naming the choices. */
export function unknownCompatApiError(name: string): string {
  return `compat API "${name}" is not one of ${COMPAT_APIS.join(', ')} (COPPERHEAD_COMPAT_API or "compatApi" in .copperhead/config.json)`;
}

/** Where an OpenAI-compatible run points, and which variable holds its key. */
export interface CompatSettings {
  /** Endpoint base URL; undefined means the client's own default (OpenAI). */
  baseURL?: string;
  /** Name of the env var holding the key. Never the key itself. */
  apiKeyEnv: string;
  /** Set only for the Responses API; absent means Chat Completions. */
  api?: 'responses';
  /**
   * The configured API name when it is not one copperhead speaks. Carried,
   * not thrown: only a compat run reads these settings, so makeProvider and
   * doctor refuse it there (unknownCompatApiError).
   */
  unknownApi?: string;
}

/** The credential variable used when nothing else is configured. */
export const DEFAULT_API_KEY_ENV = 'OPENAI_API_KEY';

/**
 * Resolve the compatible-endpoint settings: environment wins over config, the
 * same direction as `resolveModel`'s chain. These are *settings*, not a
 * provider selector — only the `compat` route reads them (design D1/D2), so an
 * exported COPPERHEAD_BASE_URL never silently redirects a `gpt-5` run.
 */
export function resolveCompatSettings(config: CopperheadConfig, env = process.env): CompatSettings {
  const baseURL = env.COPPERHEAD_BASE_URL?.trim() || config.baseURL?.trim();
  const apiKeyEnv = env.COPPERHEAD_API_KEY_ENV?.trim() || config.apiKeyEnv?.trim() || DEFAULT_API_KEY_ENV;
  const api = env.COPPERHEAD_COMPAT_API?.trim() || config.compatApi?.trim() || 'chat';
  return {
    ...(baseURL ? { baseURL } : {}),
    apiKeyEnv,
    ...(api === 'responses' ? { api: 'responses' as const } : {}),
    ...((COMPAT_APIS as readonly string[]).includes(api) ? {} : { unknownApi: api }),
  };
}

/**
 * True when a resolved model id routes through the `compat` provider (D1/D2).
 * The single source of truth for that gate: `makeProvider` uses it to decide
 * whether to consult `CompatSettings` at all, and the response cache (loop.ts)
 * uses it to decide whether a run's cache key may depend on `baseURL` — a
 * non-compat run (gpt-5, claude, ...) never reads COPPERHEAD_BASE_URL, so its
 * cache key must not vary with it either, or every entry gets orphaned each
 * time the endpoint used for unrelated compat testing changes.
 */
export function isCompatModel(model: string): boolean {
  return model === 'compat' || model.startsWith('compat:');
}

/**
 * True when the endpoint is loopback, i.e. a local server such as Ollama.
 * Those need no credential (design D4); a remote endpoint always does.
 */
export function isLocalEndpoint(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    const h = new URL(baseURL).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.local');
  } catch {
    return false; // an unparseable URL is not a local endpoint; the run fails later with a clearer error
  }
}
