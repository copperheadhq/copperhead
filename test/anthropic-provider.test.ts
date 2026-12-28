import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ANTHROPIC_MAX_TOKENS, AnthropicProvider, fromAnthropicMessage, type AnthropicReply } from '../src/agent/providers/anthropic.js';
import { CUT_OFF_NOTICE, CUT_OFF_NUDGE } from '../src/agent/providers/cut-off.js';
import type { ToolSchema } from '../src/agent/types.js';

/**
 * The direct Anthropic route (AC-3.26). Current Claude models think before
 * they act, and thinking counts against max_tokens, so the provider streams
 * with a cap large enough for a big edit, and a reply the cap still cuts off
 * never dispatches the call it was writing.
 */

const tools: ToolSchema[] = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

type Seen = { path: string; body: Record<string, any> };

/** A stub Messages API that answers every request with the given server-sent events. */
async function withStubMessages(events: Array<Record<string, unknown>>, run: () => Promise<void>): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of events) res.write(`event: ${String(e['type'])}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  try {
    await run();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return seen;
}

function reply(blocks: Array<Record<string, unknown>>, stopReason: string, usage = { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 }) {
  const events: Array<Record<string, unknown>> = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage } },
  ];
  blocks.forEach((b, index) => {
    if (b['type'] === 'tool_use') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: b['id'], name: b['name'], input: {} } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: b['json'] } });
    } else if (b['type'] === 'thinking') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b['thinking'] } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } });
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b['text'] } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 60 } });
  events.push({ type: 'message_stop' });
  return events;
}

describe('AnthropicProvider: streamed requests with a cap a thinking model can work in (AC-3.26)', () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_BASE_URL;
  });

  it('streams with a 64,000-token default cap, reports progress, and maps calls and cache usage', async () => {
    const progress: number[] = [];
    const seen = await withStubMessages(
      reply(
        [
          { type: 'thinking', thinking: 'which file holds the setpoint?' },
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', json: '{"path":"docs/SPEC.md"}' },
        ],
        'tool_use',
      ),
      async () => {
        const p = new AnthropicProvider('claude-opus-5-5', 'sk-ant-test');
        const turn = await p.chat([{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }], tools, { onStream: (n) => progress.push(n) });
        expect(turn.text).toBe('checking');
        expect(turn.toolCalls).toEqual([{ id: 'toolu_1', name: 'read_file', args: { path: 'docs/SPEC.md' } }]);
        expect(turn.usage).toEqual({ inputTokens: 12 + 900 + 40, outputTokens: 60, cachedInputTokens: 900, cacheWriteTokens: 40 });
        expect(turn).not.toHaveProperty('nudge');
        expect(turn).not.toHaveProperty('undispatched');
      },
    );
    expect(seen[0]!.path).toBe('/v1/messages');
    expect(seen[0]!.body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: ANTHROPIC_MAX_TOKENS, stream: true });
    expect(ANTHROPIC_MAX_TOKENS).toBeGreaterThanOrEqual(32_000);
    // Thinking deltas count as progress for the watchdog, before any text.
    expect(progress.length).toBeGreaterThanOrEqual(3);
    expect(progress[0]).toBe('which file holds the setpoint?'.length);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
  });
});

describe('a streamed reply cut off at max_tokens (AC-3.26)', () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_BASE_URL;
  });

  it('dispatches the finished call, names the one the cap interrupted, and never runs its partial input', async () => {
    await withStubMessages(
      reply(
        [
          { type: 'thinking', thinking: 'two reads, then the edit' },
          { type: 'tool_use', id: 'toolu_a', name: 'read_file', json: '{"path":"docs/SPEC.md"}' },
          { type: 'tool_use', id: 'toolu_b', name: 'write_file', json: '{"path":"docs/SP' },
        ],
        'max_tokens',
      ),
      async () => {
        const turn = await new AnthropicProvider('claude-fable-5-2', 'sk-ant-test').chat([{ role: 'user', content: 'go' }], tools);
        expect(turn.toolCalls).toEqual([{ id: 'toolu_a', name: 'read_file', args: { path: 'docs/SPEC.md' } }]);
        expect(turn.undispatched).toEqual({ unavailable: [], malformed: [], truncated: ['write_file'] });
      },
    );
  });

  it('tells the model a reply that ran out while thinking was cut off', async () => {
    await withStubMessages(reply([{ type: 'thinking', thinking: 'still working it out' }], 'max_tokens'), async () => {
      const turn = await new AnthropicProvider('claude-sonnet-5-5', 'sk-ant-test').chat([{ role: 'user', content: 'go' }], tools);
      expect(turn.toolCalls).toEqual([]);
      expect(turn.nudge).toBe(CUT_OFF_NUDGE);
    });
  });
});

describe('fromAnthropicMessage: a reply cut off at max_tokens (AC-3.26)', () => {
  const usage = { input_tokens: 10, output_tokens: 8192 };
  const call = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input });

  it('never dispatches the call the cap interrupted, names it, and keeps the calls before it', () => {
    const t = fromAnthropicMessage({
      stop_reason: 'max_tokens',
      usage,
      content: [{ type: 'thinking' }, call('a', 'read_file', { path: 'a' }), call('b', 'write_file', { path: 'docs/SP' })],
    } as AnthropicReply);
    expect(t.toolCalls.map((c) => c.id)).toEqual(['a']);
    expect(t.undispatched).toEqual({ unavailable: [], malformed: [], truncated: ['write_file'] });
    expect(t.notice).toBeUndefined();
  });

  it('tells the model a reply that ran out while thinking was cut off, instead of the generic nudge', () => {
    // The stalls that motivated this: 8,192 output tokens of thinking, no call.
    const t = fromAnthropicMessage({ stop_reason: 'max_tokens', usage, content: [{ type: 'thinking' }] } as AnthropicReply);
    expect(t.toolCalls).toEqual([]);
    expect(t.nudge).toBe(CUT_OFF_NUDGE);
  });

  it('says so after the results when the cap fell after the last finished call', () => {
    const t = fromAnthropicMessage({ stop_reason: 'max_tokens', usage, content: [call('a', 'read_file'), { type: 'text', text: 'next I wi' }] } as AnthropicReply);
    expect(t.toolCalls.map((c) => c.id)).toEqual(['a']);
    expect(t.notice).toBe(CUT_OFF_NOTICE);
    expect(t.undispatched).toBeUndefined();
  });

  it('reads a reply that finished normally exactly as before', () => {
    const t = fromAnthropicMessage({ stop_reason: 'tool_use', usage, content: [call('a', 'read_file'), call('b', 'read_file')] } as AnthropicReply);
    expect(t.toolCalls.map((c) => c.id)).toEqual(['a', 'b']);
    expect(t).not.toHaveProperty('nudge');
    expect(t).not.toHaveProperty('notice');
    expect(t).not.toHaveProperty('undispatched');
  });
});
