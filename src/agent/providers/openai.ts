import { DEFAULT_API_KEY_ENV, isLocalEndpoint } from '../../config.js';
import type { ChatOpts, Msg, Provider, ToolSchema, Turn, ToolCall } from '../types.js';

/** Pointing the provider at an OpenAI-compatible endpoint (design D1). */
export interface OpenAIProviderOptions {
  /** Endpoint base URL; omitted means the client's own default (OpenAI). */
  baseURL?: string | undefined;
  /** Name of the env var holding the key. Never the key itself. */
  apiKeyEnv?: string | undefined;
  /** `responses` speaks the Responses API instead of Chat Completions. */
  api?: 'responses' | undefined;
}

/**
 * The Responses path's output cap when the caller sets none. A reasoning
 * model's reasoning counts against `max_output_tokens`, so the Chat Completions
 * default (8192) can be spent before the reply starts; a reply cut off anyway
 * comes back as a nudge (fromResponsesOutput).
 */
export const RESPONSES_MAX_OUTPUT_TOKENS = 32_768;

export class OpenAIProvider implements Provider {
  readonly name: string;
  private readonly apiKey: string | undefined;
  private readonly baseURL: string | undefined;
  private readonly api: 'responses' | undefined;

  constructor(
    private readonly model = 'gpt-5',
    opts: OpenAIProviderOptions = {},
    env: NodeJS.ProcessEnv = process.env,
  ) {
    // Credentials are always resolved through a named env var, never accepted
    // as a literal value: the one way to supply a key keeps application code
    // from ever holding one directly (mirrors AC-4.1 elsewhere). Tests inject
    // fake values through the `env` argument, not through opts.
    const keyEnv = opts.apiKeyEnv ?? DEFAULT_API_KEY_ENV;
    this.baseURL = opts.baseURL;
    this.api = opts.api;
    // A compat endpoint must be structurally ineligible for the paid
    // OpenAI/Anthropic failover in otherProvider() (loop.ts) — it is not
    // OpenAI, and a rate limit there must never silently redirect a run the
    // user deliberately pointed elsewhere to someone else's paid API.
    this.name = this.baseURL ? 'openai-compat' : 'openai';
    this.apiKey = env[keyEnv];
    // A loopback endpoint (Ollama) serves the same API with no credential, and
    // it is the one backend that is both free and fully local — requiring a
    // dummy key there would be a papercut on the most useful config (D4).
    if (!this.apiKey && !isLocalEndpoint(this.baseURL)) {
      throw new Error(`${keyEnv} is not set`);
    }
  }

  async chat(messages: Msg[], tools: ToolSchema[], opts: ChatOpts = {}): Promise<Turn> {
    const { default: OpenAI } = await import('openai');
    const client = new OpenAI({
      // A local endpoint may legitimately have no key, but the client still
      // wants a non-empty string, so send a placeholder it will never check.
      apiKey: this.apiKey ?? 'no-key-required',
      ...(this.baseURL ? { baseURL: this.baseURL } : {}),
    });
    if (this.api === 'responses') return chatResponses(client, this.model, messages, tools, opts);
    const res = await client.chat.completions.create({
      model: this.model,
      max_completion_tokens: opts.maxTokens ?? 8192,
      messages: messages.map((m) => {
        switch (m.role) {
          case 'system':
            return { role: 'system' as const, content: m.content };
          case 'user':
            return { role: 'user' as const, content: m.content };
          case 'assistant':
            return {
              role: 'assistant' as const,
              content: m.content,
              ...(m.toolCalls?.length
                ? {
                    tool_calls: m.toolCalls.map(serializeToolCall),
                  }
                : {}),
            };
          case 'tool':
            return { role: 'tool' as const, tool_call_id: m.toolCallId, content: m.content };
        }
      }),
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function' as const,
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    }, opts.signal ? { signal: opts.signal } : undefined);
    const choice = res.choices[0];
    // Capture any non-standard properties returned by the API (e.g. Gemini thought
    // signatures) so they can be echoed back on subsequent turns. Dropping them
    // causes reasoning-model backends to reject the follow-up request with 400.
    const toolCalls = ((choice?.message.tool_calls ?? []) as unknown as Record<string, unknown>[]).map(parseToolCall);
    // Cached prompt tokens are a subset of prompt_tokens, billed at a fraction of
    // the input price (OpenAI, Azure OpenAI); Azure also reports the tokens a
    // request wrote to the cache, which it bills above the input price. Each is
    // reported only when the endpoint says, because an absent figure and a zero
    // one mean different costs.
    const details = (
      res.usage as { prompt_tokens_details?: { cached_tokens?: number | null; cache_write_tokens?: number | null } | null } | undefined
    )?.prompt_tokens_details;
    const cached = details?.cached_tokens;
    const written = details?.cache_write_tokens;
    return {
      text: choice?.message.content ?? null,
      toolCalls,
      usage: {
        inputTokens: res.usage?.prompt_tokens ?? 0,
        outputTokens: res.usage?.completion_tokens ?? 0,
        ...(typeof cached === 'number' ? { cachedInputTokens: cached } : {}),
        ...(typeof written === 'number' ? { cacheWriteTokens: written } : {}),
      },
    };
  }
}

function safeParse(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return { _raw: s };
  }
}

export function serializeToolCall(t: ToolCall) {
  return {
    id: t.id,
    type: 'function' as const,
    function: { name: t.name, arguments: JSON.stringify(t.args) },
    // Preserve vendor-specific tool-call fields (e.g. Gemini thought signatures).
    // Dropping them makes the next turn's request 400.
    ...(t.extra || {}),
  };
}

export function parseToolCall(t: Record<string, unknown>): ToolCall {
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t)) {
    if (k !== 'id' && k !== 'type' && k !== 'function') {
      extra[k] = v;
    }
  }
  const fn = t.function as { name: string; arguments: string };
  return {
    id: t.id as string,
    name: fn.name,
    args: safeParse(fn.arguments),
    ...(Object.keys(extra).length ? { extra } : {}),
  };
}

// ---------------------------------------------------------------------------
// The Responses API (compat route, `api: 'responses'`)
// ---------------------------------------------------------------------------

/**
 * Reasoning items a Responses turn produced, kept on the first tool call so
 * the next turn can hand them back: a reasoning model that calls tools expects
 * its reasoning before its calls. Requests are stateless (`store: false`), so
 * the items carry their reasoning encrypted, which the endpoint can read back
 * and no one else can.
 */
const REASONING_KEY = 'responsesReasoning';

type ResponsesClient = { responses: { create: (body: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown> } };

/** copperhead's message history as Responses input items. */
export function toResponsesInput(messages: Msg[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    switch (m.role) {
      case 'system':
      case 'user':
        items.push({ role: m.role, content: m.content });
        break;
      case 'assistant': {
        // Back in the order the model produced them: its reasoning first, then
        // the reply's prose and calls.
        const reasoning = m.toolCalls?.[0]?.extra?.[REASONING_KEY];
        if (Array.isArray(reasoning)) items.push(...(reasoning as Array<Record<string, unknown>>));
        if (m.content) items.push({ role: 'assistant', content: m.content });
        for (const t of m.toolCalls ?? []) {
          items.push({ type: 'function_call', call_id: t.id, name: t.name, arguments: JSON.stringify(t.args) });
        }
        break;
      }
      case 'tool':
        items.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content });
        break;
    }
  }
  return items;
}

/** What the loop tells the model when its reply hit the output cap. */
export const CUT_OFF_NUDGE =
  'Your last reply was cut off at the output token limit before it finished, so none of its unfinished tool calls ran. ' +
  'Take one smaller step: a shorter reply, or a single tool call with smaller arguments.';

/**
 * What the loop tells the model, after the results of the calls that did run,
 * when a reply cut off at the output cap still finished some calls.
 */
export function cutOffNotice(dropped: string[]): string {
  const lost = dropped.length
    ? `Its unfinished ${dropped.length > 1 ? 'calls' : 'call'} to ${dropped.map((n) => `"${n}"`).join(', ')} did not run, so nothing ${dropped.length > 1 ? 'they describe' : 'it describes'} happened. `
    : '';
  return (
    'Your last reply was cut off at the output token limit; only the calls whose results are above ran. ' +
    lost +
    'Continue from these results in smaller steps.'
  );
}

/**
 * A Responses reply as a copperhead Turn. A `failed` reply, or one left
 * `incomplete` for any reason but the output cap, throws: there is nothing to
 * act on. One cut off at the output cap keeps only the calls it finished. It
 * carries CUT_OFF_NUDGE for a turn left with no call, and a cutOffNotice,
 * naming the calls that were dropped, for one whose finished calls run.
 */
export function fromResponsesOutput(res: Record<string, unknown>): Turn {
  const status = res['status'];
  if (status === 'failed') {
    const error = (res['error'] ?? {}) as { code?: unknown; message?: unknown };
    throw new Error(`Responses reply failed${error.code ? ` (${String(error.code)})` : ''}: ${String(error.message ?? 'no error given')}`);
  }
  const cutOff = status === 'incomplete';
  if (cutOff) {
    const reason = String((res['incomplete_details'] as { reason?: unknown } | null | undefined)?.reason ?? 'no reason given');
    if (reason !== 'max_output_tokens') throw new Error(`Responses reply incomplete: ${reason}`);
  }
  // A call the cap interrupted has partial arguments; never dispatch it.
  const unfinished = (o: Record<string, unknown>): boolean =>
    cutOff && o['type'] === 'function_call' && o['status'] !== undefined && o['status'] !== 'completed';
  const all = Array.isArray(res['output']) ? (res['output'] as Array<Record<string, unknown>>) : [];
  const dropped = all.filter(unfinished).map((o) => String(o['name'] ?? 'unnamed'));
  const output = all.filter((o) => !unfinished(o));
  const reasoning = output.filter((o) => o['type'] === 'reasoning');
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const o of output) {
    if (o['type'] === 'message' && Array.isArray(o['content'])) {
      for (const c of o['content'] as Array<Record<string, unknown>>) {
        if (c['type'] === 'output_text' && typeof c['text'] === 'string') texts.push(c['text']);
      }
    } else if (o['type'] === 'function_call') {
      toolCalls.push({
        id: String(o['call_id'] ?? o['id']),
        name: String(o['name']),
        args: safeParse(String(o['arguments'] ?? '{}')),
        ...(toolCalls.length === 0 && reasoning.length > 0 ? { extra: { [REASONING_KEY]: reasoning } } : {}),
      });
    }
  }
  const usage = (res['usage'] ?? {}) as {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number | null; cache_write_tokens?: number | null } | null;
  };
  const cached = usage.input_tokens_details?.cached_tokens;
  const written = usage.input_tokens_details?.cache_write_tokens;
  return {
    text: texts.length ? texts.join('\n') : null,
    toolCalls,
    ...(cutOff ? { nudge: CUT_OFF_NUDGE } : {}),
    ...(cutOff && toolCalls.length ? { notice: cutOffNotice(dropped) } : {}),
    usage: {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      ...(typeof cached === 'number' ? { cachedInputTokens: cached } : {}),
      ...(typeof written === 'number' ? { cacheWriteTokens: written } : {}),
    },
  };
}

async function chatResponses(client: unknown, model: string, messages: Msg[], tools: ToolSchema[], opts: ChatOpts): Promise<Turn> {
  const res = await (client as ResponsesClient).responses.create(
    {
      model,
      input: toResponsesInput(messages),
      max_output_tokens: opts.maxTokens ?? RESPONSES_MAX_OUTPUT_TOKENS,
      // Stateless: the endpoint keeps nothing, and the reasoning comes back
      // encrypted so the next turn can replay it (REASONING_KEY).
      store: false,
      include: ['reasoning.encrypted_content'],
      ...(tools.length
        ? { tools: tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })) }
        : {}),
    },
    opts.signal ? { signal: opts.signal } : undefined,
  );
  return fromResponsesOutput(res as Record<string, unknown>);
}
