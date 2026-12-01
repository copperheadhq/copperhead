import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { COMPAT_MAX_RETRIES, OpenAIProvider, fromResponsesOutput, toResponsesInput } from '../src/agent/providers/openai.js';
import { resolveCompatSettings, type CopperheadConfig } from '../src/config.js';
import type { Msg, ToolSchema } from '../src/agent/types.js';

/**
 * The compat route's Responses API path (AC-3.24). Some reasoning models
 * accept function tools only on /responses; Azure OpenAI's gpt-6-astra
 * answers Chat Completions with tools by naming /responses as the fix. A stub
 * server pins the wire contract: the path, the stateless request, the tool
 * shape, and how reasoning rides from one turn to the next.
 */

const tools: ToolSchema[] = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

type Seen = { path: string; auth?: string; body: Record<string, any> };

async function withStubResponses(replies: unknown[], run: (p: OpenAIProvider) => Promise<void>): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(raw) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(replies[Math.min(seen.length - 1, replies.length - 1)]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(new OpenAIProvider('gpt-6-astra', { baseURL: `http://127.0.0.1:${port}/openai/v1`, apiKeyEnv: 'AZ_KEY', api: 'responses' }, { AZ_KEY: 'az-test' }));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return seen;
}

const REASONING = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-blob' };

function reply(output: unknown[], usage: Record<string, unknown> = { input_tokens: 120, output_tokens: 30 }) {
  return { id: 'resp_1', object: 'response', status: 'completed', model: 'gpt-6-astra', output, usage };
}

describe('OpenAIProvider: compat Responses API (AC-3.24)', () => {
  it('posts a stateless /responses request with function tools and encrypted reasoning', async () => {
    const seen = await withStubResponses([reply([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }])], async (p) => {
      const turn = await p.chat([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], tools, { maxTokens: 4096 });
      expect(turn.text).toBe('ok');
      expect(turn.toolCalls).toEqual([]);
    });
    expect(seen[0]!.path).toBe('/openai/v1/responses');
    expect(seen[0]!.auth).toBe('Bearer az-test');
    expect(seen[0]!.body).toMatchObject({
      model: 'gpt-6-astra',
      max_output_tokens: 4096,
      store: false,
      include: ['reasoning.encrypted_content'],
      input: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      tools: [{ type: 'function', name: 'read_file', description: 'Read a file', strict: false }],
    });
    expect(seen[0]!.body.tools[0].parameters).toEqual(tools[0]!.parameters);
  });

  it('carries a turn\'s reasoning on its first tool call and hands it back before the calls next turn', async () => {
    const first = reply(
      [
        REASONING,
        { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'read_file', arguments: '{"path":"docs/SPEC.md"}' },
        { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'read_file', arguments: '{"path":"docs/BOM.md"}' },
      ],
      { input_tokens: 2417, output_tokens: 40, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 2414 } },
    );
    const second = reply([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }]);
    const seen = await withStubResponses([first, second], async (p) => {
      const msgs: Msg[] = [{ role: 'user', content: 'read both' }];
      const t1 = await p.chat(msgs, tools);
      expect(t1.toolCalls.map((c) => [c.id, c.name, c.args])).toEqual([
        ['call_a', 'read_file', { path: 'docs/SPEC.md' }],
        ['call_b', 'read_file', { path: 'docs/BOM.md' }],
      ]);
      expect(t1.toolCalls[0]!.extra).toEqual({ responsesReasoning: [REASONING] });
      expect(t1.toolCalls[1]!.extra).toBeUndefined();
      expect(t1.usage).toEqual({ inputTokens: 2417, outputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 2414 });
      msgs.push({ role: 'assistant', content: t1.text, toolCalls: t1.toolCalls });
      msgs.push({ role: 'tool', toolCallId: 'call_a', content: 'spec text' });
      msgs.push({ role: 'tool', toolCallId: 'call_b', content: 'bom text' });
      expect((await p.chat(msgs, tools)).text).toBe('done');
    });
    expect(seen[1]!.body.input).toEqual([
      { role: 'user', content: 'read both' },
      REASONING,
      { type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '{"path":"docs/SPEC.md"}' },
      { type: 'function_call', call_id: 'call_b', name: 'read_file', arguments: '{"path":"docs/BOM.md"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'spec text' },
      { type: 'function_call_output', call_id: 'call_b', output: 'bom text' },
    ]);
  });

  it('reads a reply with no output, or unparseable arguments, without throwing', () => {
    expect(fromResponsesOutput({})).toEqual({ text: null, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } });
    const t = fromResponsesOutput({ output: [{ type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{not json' }] });
    expect(t.toolCalls[0]!.args).toEqual({ _raw: '{not json' });
  });

  it('keeps an assistant turn\'s prose as an assistant message ahead of its calls', () => {
    expect(toResponsesInput([{ role: 'assistant', content: 'checking', toolCalls: [{ id: 'c', name: 'read_file', args: {} }] }])).toEqual([
      { role: 'assistant', content: 'checking' },
      { type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{}' },
    ]);
  });
});

describe('compat API selection and retries', () => {
  const config = { docs: 'docs' } as unknown as CopperheadConfig;

  it('selects the Responses API from COPPERHEAD_COMPAT_API or config, and Chat Completions by default', () => {
    expect(resolveCompatSettings(config, {})).not.toHaveProperty('api');
    expect(resolveCompatSettings(config, { COPPERHEAD_COMPAT_API: 'chat' })).not.toHaveProperty('api');
    expect(resolveCompatSettings(config, { COPPERHEAD_COMPAT_API: 'responses' })).toMatchObject({ api: 'responses' });
    expect(resolveCompatSettings({ ...config, compatApi: 'responses' }, {})).toMatchObject({ api: 'responses' });
  });

  it('refuses an API it does not speak, naming the choices', () => {
    expect(() => resolveCompatSettings(config, { COPPERHEAD_COMPAT_API: 'completions' })).toThrow(/not one of chat, responses/);
  });

  it('waits out a compat endpoint\'s rate limit rather than failing the turn (AC-3.25)', () => {
    // A per-deployment token limit below copperhead's per-turn context makes a
    // 429 routine; the SDK honours retry-after across these attempts.
    expect(COMPAT_MAX_RETRIES).toBeGreaterThanOrEqual(6);
  });
});
