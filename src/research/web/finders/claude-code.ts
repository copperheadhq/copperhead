/**
 * The Claude Code finder session (add-part-verification D20): one Agent SDK
 * `query()` per ask, on the user's saved login, with the built-ins `WebSearch`
 * and `WebFetch` and nothing else, in an empty temporary directory.
 *
 * It is a different session from the agent loop's provider
 * (src/agent/providers/claude-code.ts), which keeps every built-in disabled:
 * nothing here changes that class, and a finder session is never resumed from
 * or into a loop conversation.
 *
 * What holds the session to the two tools:
 *   1. `tools` is exactly those two, so no other built-in is offered;
 *   2. `disallowedTools` names the other built-ins (no `*` here: a deny rule
 *      wins over an allow, so a wildcard would remove the two as well);
 *   3. no settings files, no MCP servers and no skills are loaded, so nothing
 *      the user configured (hooks, connectors, allow rules) joins the session;
 *   4. `canUseTool` decides every call: another tool is refused, a WebFetch URL
 *      must pass the web-evidence URL rules and resolve to a public address,
 *      and searches and fetches are counted against the part's budget;
 *   5. the tools the session reports at its start, and every tool call in its
 *      messages, are checked: a session given another tool is not run, and
 *      one that tries to call another ends without an answer.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { authHint, isAuthError, loadAgentSdkQuery, savedLoginEnv, type ImportLike, type QueryLike } from '../../../agent/providers/claude-code.js';
import { WebEvidenceRun } from '../../net.js';
import { FinderUnavailableError, MAX_URLS_PER_PART, type Finder, type FinderInput } from '../finder.js';
import { finderPrompt, finderSystemPrompt, parseFinderReply } from './prompt.js';

/** The only tools a finder session has. */
export const FINDER_TOOLS = ['WebSearch', 'WebFetch'] as const;

/** Every other built-in that acts or reads, denied by name on top of the `tools` list. */
const DENIED_BUILTINS = [
  'Agent',
  'AskUserQuestion',
  'Bash',
  'CronCreate',
  'Edit',
  'EnterWorktree',
  'Glob',
  'Grep',
  'Monitor',
  'MultiEdit',
  'NotebookEdit',
  'PushNotification',
  'Read',
  'RemoteTrigger',
  'ScheduleWakeup',
  'SendMessage',
  'Skill',
  'Task',
  'TodoWrite',
  'ToolSearch',
  'Workflow',
  'Write',
];

/** Searches one ask may make (D25's per-part limit). */
export const MAX_SEARCHES = 5;
/** Pages one ask may open: as many as it may name. */
export const MAX_FETCHES = MAX_URLS_PER_PART;
/** One turn per possible tool call, one for a refused call and one for the answer. */
const MAX_TURNS = MAX_SEARCHES + MAX_FETCHES + 2;
/** End a session that has not answered by then. */
export const SESSION_TIMEOUT_MS = 5 * 60_000;

/**
 * Failures the next part, or a second ask, would hit as well: the login, the
 * plan's limits, the model, or the service itself after the SDK's own retries.
 */
const UNAVAILABLE: Record<string, string> = {
  authentication_failed: 'it is not logged in: log in to Claude Code, or run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN',
  oauth_org_not_allowed: 'its login is not allowed by the organization',
  billing_error: 'its account has a billing problem',
  rate_limit: 'its usage limit is reached',
  model_not_found: 'its model does not exist or is not available to this login',
  overloaded: 'the service is overloaded',
  server_error: 'the service failed',
};

/** Of those, the ones that waiting does not cure. */
const NOT_WORTH_RETRYING = new Set(['authentication_failed', 'oauth_org_not_allowed', 'billing_error', 'model_not_found']);

/** The parts of a WebEvidenceRun the finder uses to judge a URL it does not fetch itself. */
export type UrlCheck = Pick<WebEvidenceRun, 'checkPublicUrl' | 'close'>;

export interface ClaudeCodeFinderOptions {
  /** The model after `claude-code:`; the login's default when absent. */
  model?: string;
  /** The Agent SDK's `query` (tests pass a fake). */
  query?: QueryLike;
  importSdk?: ImportLike;
  /** Records what the session was asked, did and answered (the run transcript, D20). */
  record?: (type: string, data: unknown) => Promise<void>;
  urlCheck?: () => UrlCheck;
  timeoutMs?: number;
}

export class ClaudeCodeFinder implements Finder {
  /** The model the session reported, once one has run. */
  private reportedModel?: string;
  /** The last answer and the part it was for, so a correction can refer to it and to no other part's. */
  private last?: { part: string; text: string };

  constructor(private readonly opts: ClaudeCodeFinderOptions = {}) {}

  get id(): Finder['id'] {
    return { provider: 'claude-code', model: this.reportedModel ?? this.opts.model ?? 'default' };
  }

  async find(input: FinderInput, correction?: string): Promise<unknown> {
    const part = JSON.stringify([input.component, input.alternate ?? null]);
    const previous = correction !== undefined && this.last?.part === part ? this.last.text : undefined;
    this.last = undefined;
    const prompt = finderPrompt(input, correction, previous);
    await this.record('finder-start', { ...this.id, mpn: input.mpn, prompt });
    try {
      const text = await this.session(prompt, finderSystemPrompt(input.limits));
      this.last = { part, text };
      await this.record('finder-answer', { ...this.id, mpn: input.mpn, text });
      return parseFinderReply(text);
    } catch (err) {
      await this.record('finder-error', { ...this.id, mpn: input.mpn, error: (err as Error).message });
      throw err;
    }
  }

  private async record(type: string, data: unknown): Promise<void> {
    await this.opts.record?.(type, data);
  }

  /** One session, start to end; returns its final text. */
  private async session(prompt: string, systemPrompt: string): Promise<string> {
    let query: QueryLike;
    try {
      query = this.opts.query ?? (await loadAgentSdkQuery(this.opts.importSdk));
    } catch (err) {
      throw new FinderUnavailableError((err as Error).message);
    }
    const timeoutMs = this.opts.timeoutMs ?? SESSION_TIMEOUT_MS;
    const aborter = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      aborter.abort();
    }, timeoutMs);
    const urls = this.opts.urlCheck?.() ?? new WebEvidenceRun();
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'copperhead-finder-'));
    const used = { WebSearch: 0, WebFetch: 0 };
    // the service's own word for why it stopped, seen before the error itself
    let failure: string | undefined;
    try {
      let answer: string | undefined;
      for await (const msg of query({
        prompt,
        options: {
          systemPrompt,
          ...(this.opts.model ? { model: this.opts.model } : {}),
          abortController: aborter,
          tools: [...FINDER_TOOLS],
          disallowedTools: DENIED_BUILTINS,
          permissionMode: 'default',
          canUseTool: async (name, toolInput) => {
            const why = await this.refusal(name, toolInput, used, urls);
            await this.record('finder-tool', { tool: name, input: toolInput, ...(why === null ? { allowed: true } : { allowed: false, why }) });
            return why === null ? { behavior: 'allow', updatedInput: toolInput } : { behavior: 'deny', message: why };
          },
          settingSources: [],
          mcpServers: {},
          strictMcpConfig: true,
          skills: [],
          persistSession: false,
          cwd,
          env: savedLoginEnv(),
          maxTurns: MAX_TURNS,
        },
      })) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          const extra = (msg.tools ?? []).filter((t) => !isFinderTool(t));
          if (extra.length) throw new FinderUnavailableError(`the session was given tools it must not have (${extra.join(', ')}); refusing to run it`);
          if (msg.model) this.reportedModel = msg.model;
        } else if (msg.type === 'system' && msg.subtype === 'api_retry') {
          // the SDK retries a refused login for minutes; it will not start working
          if (msg.error && NOT_WORTH_RETRYING.has(msg.error)) {
            failure = msg.error;
            throw new Error(`HTTP ${msg.error_status ?? 'error'}`);
          }
        } else if (msg.type === 'assistant') {
          if (msg.error) failure = msg.error;
          for (const block of msg.message?.content ?? []) {
            if (block.type === 'tool_use' && !isFinderTool(block.name ?? '')) {
              // The SDK refuses the call itself; a page may have asked for it, so it costs this part's answer, not the run.
              throw new Error(`the session tried to call ${block.name ?? 'an unnamed tool'}, which it does not have`);
            }
          }
        } else if (msg.type === 'result') {
          await this.record('finder-usage', { ...used, usage: msg.usage });
          if (msg.subtype === 'success' && !msg.is_error) answer = msg.result ?? '';
          else throw new Error(msg.errors?.join('; ') || msg.result || msg.subtype || 'the session ended with an error');
        }
      }
      if (timedOut) throw new Error('aborted');
      if (answer === undefined) throw new Error('the session ended without an answer');
      return answer;
    } catch (err) {
      if (err instanceof FinderUnavailableError) throw err;
      if (timedOut) throw new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`);
      const detail = (err as Error).message;
      if (failure !== undefined && UNAVAILABLE[failure]) throw new FinderUnavailableError(`claude-code cannot search: ${UNAVAILABLE[failure]} (${detail})`);
      if (isAuthError(err)) throw new FinderUnavailableError(authHint(detail));
      if ((err as { status?: number }).status === 429) throw new FinderUnavailableError(`claude-code cannot search: ${UNAVAILABLE.rate_limit} (${detail})`);
      throw err;
    } finally {
      clearTimeout(timer);
      // also ends the subprocess when the loop above was left early
      aborter.abort();
      urls.close();
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Why this call is refused, or null when it may run. */
  private async refusal(name: string, input: Record<string, unknown>, used: { WebSearch: number; WebFetch: number }, urls: UrlCheck): Promise<string | null> {
    if (!isFinderTool(name)) return `${name} is not available here; only ${FINDER_TOOLS.join(' and ')} are.`;
    const max = name === 'WebSearch' ? MAX_SEARCHES : MAX_FETCHES;
    if (used[name] >= max) return `no ${name} calls are left (${max} per part). Answer now with what you have found.`;
    // counted before the lookup below, so parallel calls cannot pass the limit together
    used[name]++;
    if (name === 'WebSearch') return null;
    const checked = await urls.checkPublicUrl(typeof input.url === 'string' ? input.url : '');
    return checked.ok ? null : `this URL cannot be fetched: ${checked.detail}. Use another page.`;
  }
}

function isFinderTool(name: string): name is (typeof FINDER_TOOLS)[number] {
  return (FINDER_TOOLS as readonly string[]).includes(name);
}
