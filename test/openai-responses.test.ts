import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import {
  CUT_OFF_NOTICE,
  CUT_OFF_NUDGE,
  OpenAIProvider,
  RESPONSES_MAX_OUTPUT_TOKENS,
  fromResponsesOutput,
  toResponsesInput,
} from '../src/agent/providers/openai.js';
import { cacheEndpointKey, makeProvider } from '../src/agent/loop.js';
import { checkCredential } from '../src/commands/doctor.js';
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

async function withStubResponses(
  replies: unknown[],
  run: (p: OpenAIProvider, baseURL: string) => Promise<void>,
): Promise<Seen[]> {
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
    const baseURL = `http://127.0.0.1:${port}/openai/v1`;
    await run(new OpenAIProvider('gpt-6-astra', { baseURL, apiKeyEnv: 'AZ_KEY', api: 'responses' }, { AZ_KEY: 'az-test' }), baseURL);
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
      expect(t1.nudge).toBeUndefined();
      expect(t1.toolCalls.map((c) => [c.id, c.name, c.args])).toEqual([
        ['call_a', 'read_file', { path: 'docs/SPEC.md' }],
        ['call_b', 'read_file', { path: 'docs/BOM.md' }],
      ]);
      expect(t1.toolCalls[0]!.extra).toEqual({
        responsesReplay: [
          REASONING,
          { type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '{"path":"docs/SPEC.md"}' },
          { type: 'function_call', call_id: 'call_b', name: 'read_file', arguments: '{"path":"docs/BOM.md"}' },
        ],
      });
      expect(t1.toolCalls[1]!.extra).toBeUndefined();
      expect(t1.usage).toEqual({ inputTokens: 2417, outputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 2414 });
      msgs.push({ role: 'assistant', content: t1.text, toolCalls: t1.toolCalls });
      msgs.push({ role: 'tool', toolCallId: 'call_a', content: 'spec text' });
      msgs.push({ role: 'tool', toolCallId: 'call_b', content: 'bom text' });
      expect((await p.chat(msgs, tools)).text).toBe('done');
    });
    expect(seen[0]!.body.max_output_tokens).toBe(RESPONSES_MAX_OUTPUT_TOKENS);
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

  it('replays a turn in the order the model produced it, interleaved reasoning included', () => {
    const second = { type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'second-blob' };
    const turn = fromResponsesOutput({
      output: [
        REASONING,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
        second,
        { type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{}' },
        { type: 'function_call', call_id: 'd', name: 'read_file', arguments: '{"path":"x"}' },
      ],
    });
    expect(turn.text).toBe('checking');
    expect(toResponsesInput([{ role: 'assistant', content: turn.text, toolCalls: turn.toolCalls }])).toEqual([
      REASONING,
      { role: 'assistant', content: 'checking' },
      second,
      { type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{}' },
      { type: 'function_call', call_id: 'd', name: 'read_file', arguments: '{"path":"x"}' },
    ]);
    // Calls that are no longer the ones the model made fall back to prose, then calls.
    expect(toResponsesInput([{ role: 'assistant', content: 'checking', toolCalls: [turn.toolCalls[0]!] }])).toEqual([
      { role: 'assistant', content: 'checking' },
      { type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{}' },
    ]);
  });

  it('drops the calls an output-capped reply did not finish, and says why', () => {
    const t = fromResponsesOutput({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [
        REASONING,
        { type: 'function_call', status: 'completed', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' },
        { type: 'reasoning', id: 'rs_b', summary: [], encrypted_content: 'before-the-cut' },
        { type: 'function_call', status: 'incomplete', call_id: 'b', name: 'read_file', arguments: '{"pa' },
      ],
    });
    expect(t.toolCalls.map((c) => c.id)).toEqual(['a']);
    // The reasoning that led to the dropped call goes with it: replayed alone,
    // with nothing after it, the endpoint would refuse it.
    expect(t.toolCalls[0]!.extra).toEqual({
      responsesReplay: [REASONING, { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' }],
    });
    expect(t.nudge).toBe(CUT_OFF_NUDGE);
    // The finished call runs; the dropped one is named after its result, and a
    // finish in the same reply would be held back (#296).
    expect(t.undispatched).toEqual({ unavailable: [], malformed: [], truncated: ['read_file'] });
    expect(t.notice).toBeUndefined();
    const after = fromResponsesOutput({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'function_call', status: 'completed', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' }],
    });
    expect(after.undispatched).toBeUndefined();
    expect(after.notice).toBe(CUT_OFF_NOTICE);
    const empty = fromResponsesOutput({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [REASONING] });
    expect(empty.toolCalls).toEqual([]);
    expect(empty.nudge).toMatch(/cut off at the output token limit/);
    expect(empty.notice).toBeUndefined();
    expect(empty.undispatched).toBeUndefined();
  });

  it('throws on a failed reply, or one stopped for any reason but the output cap', () => {
    expect(() => fromResponsesOutput({ status: 'failed', error: { code: 'server_error', message: 'boom' } })).toThrow(
      'Responses reply failed (server_error): boom',
    );
    expect(() => fromResponsesOutput({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } })).toThrow(
      'Responses reply incomplete: content_filter',
    );
  });
});

describe('compat API selection', () => {
  const config = { docs: 'docs' } as unknown as CopperheadConfig;

  it('routes a compat run to /responses from the resolved settings, and keys its cache apart', async () => {
    const env = { COPPERHEAD_COMPAT_API: 'responses', COPPERHEAD_API_KEY_ENV: 'AZ_KEY' };
    vi.stubEnv('AZ_KEY', 'az-test');
    try {
      const seen = await withStubResponses([reply([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }])], async (_p, baseURL) => {
        const settings = resolveCompatSettings(config, { ...env, COPPERHEAD_BASE_URL: baseURL });
        const provider = await makeProvider('compat:gpt-6-astra', false, settings);
        expect((await provider.chat([{ role: 'user', content: 'hi' }], tools)).text).toBe('ok');
        expect(cacheEndpointKey('compat:gpt-6-astra', settings)).toBe(`${baseURL} (responses)`);
        const chat = resolveCompatSettings(config, { COPPERHEAD_BASE_URL: baseURL });
        expect(cacheEndpointKey('compat:gpt-6-astra', chat)).toBe(baseURL);
        // A keyed route never reads the compat settings, so its key ignores them.
        expect(cacheEndpointKey('gpt-5', settings)).toBeUndefined();
      });
      expect(seen.map((s) => s.path)).toEqual(['/openai/v1/responses']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('selects the Responses API from COPPERHEAD_COMPAT_API or config, and Chat Completions by default', () => {
    expect(resolveCompatSettings(config, {})).not.toHaveProperty('api');
    expect(resolveCompatSettings(config, { COPPERHEAD_COMPAT_API: 'chat' })).not.toHaveProperty('api');
    expect(resolveCompatSettings(config, { COPPERHEAD_COMPAT_API: 'responses' })).toMatchObject({ api: 'responses' });
    expect(resolveCompatSettings({ ...config, compatApi: 'responses' }, {})).toMatchObject({ api: 'responses' });
  });

  it('refuses an API it does not speak on a compat run only, naming the choices', async () => {
    const env = { COPPERHEAD_COMPAT_API: 'completions', COPPERHEAD_BASE_URL: 'https://example.test/v1', AZ_KEY: 'k', COPPERHEAD_API_KEY_ENV: 'AZ_KEY' };
    // Resolution itself never throws: it runs for every route (doctor, review,
    // create), and a stray setting must not stop a run that never reads it.
    const settings = resolveCompatSettings(config, env);
    expect(settings).toMatchObject({ unknownApi: 'completions' });
    expect(settings).not.toHaveProperty('api');
    await expect(makeProvider('compat:gpt-6-astra', false, settings)).rejects.toThrow(/compat API "completions" is not one of chat, responses/);
    const check = checkCredential('compat:gpt-6-astra', env, settings);
    expect(check.status).toBe('fail');
    expect(check.detail).toMatch(/not one of chat, responses/);
    expect(checkCredential('claude-3-7', { ANTHROPIC_API_KEY: 'x' }, settings).status).toBe('ok');
  });
});
