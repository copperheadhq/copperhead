import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { OpenAIProvider, serializeToolCall, parseToolCall } from '../src/agent/providers/openai.js';
import type { Msg, ToolSchema } from '../src/agent/types.js';

/**
 * The OpenAI provider talks to a real SDK, so the thing worth pinning is the
 * wire contract, not the SDK's own types: which path it posts to, what the
 * request body looks like, and how a response maps onto a Turn. A stub server
 * checks all three without a network call or a key, so an SDK major bump that
 * changes the shape fails here instead of on someone's first paid run.
 */

const tools: ToolSchema[] = [
  {
    name: 'read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
];

type Seen = { path: string; auth?: string; body: Record<string, any> };

async function withStubApi(
  reply: unknown,
  run: (provider: OpenAIProvider) => Promise<void>,
): Promise<Seen> {
  let seen: Seen | null = null;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen = { path: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(raw) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const previous = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  try {
    await run(new OpenAIProvider('gpt-5', undefined, { OPENAI_API_KEY: 'sk-test' }));
  } finally {
    if (previous === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (!seen) throw new Error('the provider never called the API');
  return seen;
}

function completion(message: Record<string, unknown>) {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'gpt-5',
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  };
}

describe('OpenAIProvider — wire contract', () => {
  afterEach(() => {
    delete process.env.OPENAI_BASE_URL;
  });

  it('reports cached prompt tokens when the endpoint does, and nothing when it does not', async () => {
    // OpenAI and Azure OpenAI report the cached share of prompt_tokens under
    // prompt_tokens_details. Absent is not zero: an endpoint that does not say
    // must not be read as one that cached nothing.
    const cached = {
      ...completion({ role: 'assistant', content: 'ok' }),
      usage: { prompt_tokens: 200, completion_tokens: 7, total_tokens: 207, prompt_tokens_details: { cached_tokens: 128 } },
    };
    await withStubApi(cached, async (p) => {
      const turn = await p.chat([{ role: 'user', content: 'hi' }], tools);
      expect(turn.usage).toEqual({ inputTokens: 200, outputTokens: 7, cachedInputTokens: 128 });
    });
    // Azure OpenAI also reports what a request wrote to the cache, the shape
    // a live gpt-5.6-sol call returned on a cold 2,417-token prompt.
    const written = {
      ...completion({ role: 'assistant', content: 'ok' }),
      usage: {
        prompt_tokens: 2417,
        completion_tokens: 4,
        total_tokens: 2421,
        prompt_tokens_details: { audio_tokens: 0, cache_write_tokens: 2414, cached_tokens: 0 },
      },
    };
    await withStubApi(written, async (p) => {
      const turn = await p.chat([{ role: 'user', content: 'hi' }], tools);
      expect(turn.usage).toEqual({ inputTokens: 2417, outputTokens: 4, cachedInputTokens: 0, cacheWriteTokens: 2414 });
    });
    await withStubApi(completion({ role: 'assistant', content: 'ok' }), async (p) => {
      const turn = await p.chat([{ role: 'user', content: 'hi' }], tools);
      expect(turn.usage).not.toHaveProperty('cachedInputTokens');
    });
  });

  it('counts thinking tokens as output whether the endpoint reports them inside completion_tokens or beside it', async () => {
    // OpenAI: reasoning is part of completion_tokens (total = prompt + completion).
    const inside = {
      ...completion({ role: 'assistant', content: 'ok' }),
      usage: { prompt_tokens: 200, completion_tokens: 90, total_tokens: 290, completion_tokens_details: { reasoning_tokens: 64 } },
    };
    await withStubApi(inside, async (p) => {
      expect((await p.chat([{ role: 'user', content: 'hi' }], tools)).usage.outputTokens).toBe(90);
    });
    // Vertex AI: reasoning is reported beside completion_tokens and billed as
    // output (total = prompt + completion + reasoning), the shape a live
    // gemini-4-hydrogen call returned.
    const beside = {
      ...completion({ role: 'assistant', content: 'OK' }),
      usage: {
        prompt_tokens: 9238,
        completion_tokens: 5,
        total_tokens: 9320,
        completion_tokens_details: { reasoning_tokens: 77 },
        prompt_tokens_details: { cached_tokens: 7184 },
      },
    };
    await withStubApi(beside, async (p) => {
      expect((await p.chat([{ role: 'user', content: 'hi' }], tools)).usage).toEqual({ inputTokens: 9238, outputTokens: 82, cachedInputTokens: 7184 });
    });
  });

  it('reads a choice with no message, or no choices, as an empty turn rather than crashing', async () => {
    // gemini-3.8-flash on Vertex AI once answered a turn with a choice that had
    // no message; reading message.tool_calls threw and ended the run.
    for (const choices of [[{ index: 0, finish_reason: 'stop' }], []]) {
      const reply = { id: 'x', object: 'chat.completion', created: 0, model: 'm', choices, usage: { prompt_tokens: 9, completion_tokens: 0, total_tokens: 9 } };
      await withStubApi(reply, async (p) => {
        const turn = await p.chat([{ role: 'user', content: 'hi' }], tools);
        expect(turn.text).toBeNull();
        expect(turn.toolCalls).toEqual([]);
        expect(turn.usage).toEqual({ inputTokens: 9, outputTokens: 0 });
      });
    }
  });

  it('handles a reply cut off at max_completion_tokens instead of stalling (AC-3.24 rule)', async () => {
    const usage = { prompt_tokens: 100, completion_tokens: 8192, total_tokens: 8292 };
    const call = (id: string, name: string, args: string) => ({ id, type: 'function', function: { name, arguments: args } });
    const cut = (tool_calls: unknown[] | undefined, content: string | null) => ({
      id: 'x', object: 'chat.completion', created: 0, model: 'm', usage,
      choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) } }],
    });
    // Thinking or prose used the whole cap: no call, so the model is told why.
    await withStubApi(cut(undefined, null), async (p) => {
      const t = await p.chat([{ role: 'user', content: 'go' }], tools);
      expect(t.toolCalls).toEqual([]);
      expect(t.nudge).toMatch(/cut off at the output token limit/);
    });
    // A finished call runs; the one the cap interrupted does not, and is named.
    await withStubApi(cut([call('a', 'read_file', '{"path":"a"}'), call('b', 'write_file', '{"path":"docs/SP')], null), async (p) => {
      const t = await p.chat([{ role: 'user', content: 'go' }], tools);
      expect(t.toolCalls.map((c) => c.id)).toEqual(['a']);
      expect(t.undispatched).toEqual({ unavailable: [], malformed: [], truncated: ['write_file'] });
    });
    // A reply that finished normally is read as before.
    await withStubApi(completion({ role: 'assistant', content: 'ok' }), async (p) => {
      const t = await p.chat([{ role: 'user', content: 'hi' }], tools);
      expect(t).not.toHaveProperty('nudge');
      expect(t).not.toHaveProperty('undispatched');
    });
  });

  it('refuses to construct without a key rather than failing mid-run', () => {
    expect(() => new OpenAIProvider('gpt-5', undefined)).toThrow('OPENAI_API_KEY is not set');
  });

  it('posts chat completions with the key, model, token cap, roles, and tools', async () => {
    const messages: Msg[] = [
      { role: 'system', content: 'You are copperhead.' },
      { role: 'user', content: 'inspect docs/SPEC.md' },
    ];
    const seen = await withStubApi(completion({ role: 'assistant', content: 'ok' }), async (p) => {
      const turn = await p.chat(messages, tools, { maxTokens: 4096 });
      expect(turn.text).toBe('ok');
      expect(turn.toolCalls).toEqual([]);
      expect(turn.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    });

    expect(seen.path).toBe('/v1/chat/completions');
    expect(seen.auth).toBe('Bearer sk-test');
    expect(seen.body.model).toBe('gpt-5');
    // Reasoning models reject max_tokens; the provider must send the newer field.
    expect(seen.body.max_completion_tokens).toBe(4096);
    expect(seen.body.max_tokens).toBeUndefined();
    expect(seen.body.messages.map((m: Msg) => m.role)).toEqual(['system', 'user']);
    expect(seen.body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'read_file', description: 'Read a file', parameters: tools[0].parameters },
      },
    ]);
  });

  it('omits tools entirely when the tool list is empty (spec gating)', async () => {
    const seen = await withStubApi(completion({ role: 'assistant', content: 'ok' }), async (p) => {
      await p.chat([{ role: 'user', content: 'hi' }], []);
    });
    expect(seen.body.tools).toBeUndefined();
    expect(seen.body.max_completion_tokens).toBe(8192);
  });

  it('round-trips vendor tool-call fields in both directions', async () => {
    const withSignature = completion({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.kicad_sch"}' },
          thought_signature: 'sig-xyz',
        },
      ],
    });

    const seen = await withStubApi(withSignature, async (p) => {
      const turn = await p.chat(
        [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'c0', name: 'x', args: { a: 1 }, extra: { thought_signature: 'sig-prev' } }],
          },
          { role: 'tool', toolCallId: 'c0', content: 'ok' },
        ],
        tools,
      );
      // Parsed out of the response: args decoded, unknown fields kept in extra.
      expect(turn.text).toBeNull();
      expect(turn.toolCalls).toEqual([
        {
          id: 'call_1',
          name: 'read_file',
          args: { path: 'a.kicad_sch' },
          extra: { thought_signature: 'sig-xyz' },
        },
      ]);
    });

    // Sent back up on the next turn: dropping this 400s reasoning backends.
    const assistant = seen.body.messages[1];
    expect(assistant.tool_calls[0].thought_signature).toBe('sig-prev');
    expect(assistant.tool_calls[0].function).toEqual({ name: 'x', arguments: '{"a":1}' });
    expect(seen.body.messages[2]).toEqual({ role: 'tool', tool_call_id: 'c0', content: 'ok' });
  });

  it('survives a response with no choices and no usage', async () => {
    await withStubApi({ id: 'x', object: 'chat.completion', created: 1, model: 'gpt-5', choices: [] }, async (p) => {
      const turn = await p.chat([{ role: 'user', content: 'hi' }], []);
      expect(turn).toEqual({ text: null, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } });
    });
  });
});

describe('OpenAIProvider — tool-call codecs', () => {
  it('keeps malformed arguments as _raw instead of throwing', () => {
    expect(parseToolCall({ id: 'c1', type: 'function', function: { name: 'f', arguments: '{not json' } })).toEqual({
      id: 'c1',
      name: 'f',
      args: { _raw: '{not json' },
    });
  });

  it('emits no extra key when a tool call carries only the standard fields', () => {
    const call = parseToolCall({ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } });
    expect('extra' in call).toBe(false);
    expect(serializeToolCall(call)).toEqual({
      id: 'c1',
      type: 'function',
      function: { name: 'f', arguments: '{}' },
    });
  });
});
