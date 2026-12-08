import type { ChatOpts, Msg, Provider, ToolCall, ToolSchema, Turn } from '../types.js';
import { CUT_OFF_NOTICE, CUT_OFF_NUDGE } from './cut-off.js';

/**
 * The output cap when the caller sets none (AC-3.26). Current Claude models
 * think before they act, and thinking counts against max_tokens, so a large
 * edit could exhaust 8,192 tokens before its tool call was written. Requests
 * stream, which the SDK requires for a cap this size, and which lets the
 * turn watchdog see progress.
 */
export const ANTHROPIC_MAX_TOKENS = 64_000;

type CacheControl = { cache_control?: { type: 'ephemeral' } };
type AnthropicContent = (
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string }
) &
  CacheControl;

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';

  constructor(
    private readonly model = 'claude-sonnet-5',
    private readonly apiKey = process.env.ANTHROPIC_API_KEY,
  ) {
    if (!this.apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  }

  /**
   * The loop resends the full conversation every turn, which is quadratic in
   * input tokens. Three ephemeral cache_control breakpoints (system prompt,
   * last tool definition, last block of the final message) cache the stable
   * prefix plus the conversation up to the previous turn, cutting repeated
   * input cost by roughly an order of magnitude on multi-turn runs.
   */
  async chat(messages: Msg[], tools: ToolSchema[], opts: ChatOpts = {}): Promise<Turn> {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: this.apiKey });

    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const conv: { role: 'user' | 'assistant'; content: AnthropicContent[] }[] = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') {
        conv.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
      } else if (m.role === 'assistant') {
        const content: AnthropicContent[] = [];
        if (m.content) content.push({ type: 'text', text: m.content });
        for (const t of m.toolCalls ?? []) {
          content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.args });
        }
        if (content.length) conv.push({ role: 'assistant', content });
      } else {
        // tool results are user-role content blocks in the Anthropic API
        const prev = conv[conv.length - 1];
        const block: AnthropicContent = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
        if (prev && prev.role === 'user') {
          prev.content.push(block);
        } else {
          conv.push({ role: 'user', content: [block] });
        }
      }
    }

    const lastMsg = conv[conv.length - 1];
    const lastBlock = lastMsg?.content[lastMsg.content.length - 1];
    if (lastBlock) lastBlock.cache_control = { type: 'ephemeral' };

    const toolDefs = tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as never,
      ...(i === tools.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
    }));

    const stream = client.messages.stream(
      {
        model: this.model,
        max_tokens: opts.maxTokens ?? ANTHROPIC_MAX_TOKENS,
        ...(system ? { system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] } : {}),
        messages: conv as never,
        ...(tools.length ? { tools: toolDefs as never } : {}),
      },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    // Every delta is progress for the turn watchdog, thinking included.
    let streamed = 0;
    stream.on('streamEvent', (event) => {
      if (event.type !== 'content_block_delta') return;
      const d = event.delta as { text?: string; partial_json?: string; thinking?: string };
      streamed += (d.text ?? d.partial_json ?? d.thinking ?? '').length;
      opts.onStream?.(streamed);
    });
    return fromAnthropicMessage((await stream.finalMessage()) as unknown as AnthropicReply);
  }
}

/** The parts of a Messages API reply copperhead reads. */
export interface AnthropicReply {
  content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  stop_reason?: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}

/**
 * A Messages API reply as a copperhead Turn (AC-3.26). A reply that stopped at
 * max_tokens was cut off: a tool_use it was still writing, always its last
 * block, has partial input and is never dispatched. It becomes the turn's
 * `undispatched.truncated`, so the loop names it after the results of the
 * calls that ran and holds back a `finish` beside it (#296). With no call
 * left the turn carries CUT_OFF_NUDGE; cut off after its last call, it
 * carries CUT_OFF_NOTICE.
 */
export function fromAnthropicMessage(res: AnthropicReply): Turn {
  const cutOff = res.stop_reason === 'max_tokens';
  const last = res.content[res.content.length - 1];
  const truncated = cutOff && last?.type === 'tool_use' ? last : undefined;
  let text: string | null = null;
  const toolCalls: ToolCall[] = [];
  for (const block of res.content) {
    if (block.type === 'text') text = (text ?? '') + (block.text ?? '');
    if (block.type === 'tool_use' && block !== truncated) {
      toolCalls.push({ id: String(block.id), name: String(block.name), args: (block.input ?? {}) as Record<string, unknown> });
    }
  }
  const dropped = truncated ? [String(truncated.name)] : [];
  // input_tokens excludes cached tokens; sum them so the run summary stays
  // honest about volume (the discount shows up on the bill, not here).
  const usage = res.usage;
  return {
    text,
    toolCalls,
    ...(cutOff && !toolCalls.length ? { nudge: CUT_OFF_NUDGE } : {}),
    ...(cutOff && toolCalls.length && dropped.length ? { undispatched: { unavailable: [], malformed: [], truncated: dropped } } : {}),
    ...(cutOff && toolCalls.length && !dropped.length ? { notice: CUT_OFF_NOTICE } : {}),
    usage: {
      inputTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
      ...(typeof usage.cache_read_input_tokens === 'number' ? { cachedInputTokens: usage.cache_read_input_tokens } : {}),
      ...(typeof usage.cache_creation_input_tokens === 'number' ? { cacheWriteTokens: usage.cache_creation_input_tokens } : {}),
    },
  };
}
