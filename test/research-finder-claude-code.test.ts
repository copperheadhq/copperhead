/**
 * The Claude Code finder session (add-part-verification D20, step 5) with a
 * fake Agent SDK: the options that isolate it, the blind prompt, the correction
 * turn, the per-call gate, its failures, and that the agent loop's own
 * sessions keep every built-in off.
 */
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeProvider, type QueryArgs, type QueryLike, type QueryMessage, type QueryOptions } from '../src/agent/providers/claude-code.js';
import { Transcript } from '../src/agent/transcript.js';
import { VerifyUsageError } from '../src/research/verify.js';
import { FinderUnavailableError, runFinder, type FinderInput } from '../src/research/web/finder.js';
import { ClaudeCodeFinder, FINDER_TOOLS, MAX_FETCHES, MAX_SEARCHES, type ClaudeCodeFinderOptions } from '../src/research/web/finders/claude-code.js';
import { parseFinderReply } from '../src/research/web/finders/prompt.js';
import { selectFinder } from '../src/research/web/finders/select.js';
import { C5, R3, SHOP, fixture, webVerifyHarness } from './support/web-verify.js';

const INPUT: FinderInput = {
  component: 'internal-component-id',
  alternate: 'internal-alternate-key',
  category: 'capacitor',
  mpn: 'CL21A106KAYNNNE',
  manufacturer: 'Samsung Electro-Mechanics',
  suppliers: [{ supplier: 'lcsc', partNumber: 'C15850' }],
  fields: [{ name: 'voltage', label: 'rated voltage', hints: ['voltage - rated'] }],
  limits: { urlsPerPart: 8 },
};
const GOOD = { pages: [SHOP] };

const init = (tools: string[] = [...FINDER_TOOLS]): QueryMessage => ({ type: 'system', subtype: 'init', tools, model: 'claude-reported' });
const done = (result: string): QueryMessage => ({ type: 'result', subtype: 'success', is_error: false, result });
const answer = (v: unknown): QueryMessage[] => [init(), done(JSON.stringify(v))];

/** A fake SDK giving one scripted session per call, recording what each was asked. */
function fake(sessions: (QueryMessage[] | ((o: QueryOptions) => AsyncIterable<QueryMessage>))[]) {
  const calls: QueryArgs[] = [];
  const query: QueryLike = (args) => {
    const s = sessions[calls.length] ?? sessions[sessions.length - 1]!;
    calls.push(args);
    if (typeof s === 'function') return s(args.options!);
    return (async function* () {
      yield* s;
    })();
  };
  return { query, calls };
}
const urlCheck: ClaudeCodeFinderOptions['urlCheck'] = () => ({
  checkPublicUrl: async (raw) => (raw.startsWith('https://ok.') ? { ok: true, url: new URL(raw) } : { ok: false, detail: 'not public' }),
  close: () => {},
});
const finderOf = (query: QueryLike, extra: ClaudeCodeFinderOptions = {}) => new ClaudeCodeFinder({ query, urlCheck, ...extra });

describe('the session is isolated', () => {
  it('has exactly WebSearch and WebFetch, no settings, MCP servers, skills or saved session, and an empty temp cwd that is removed', async () => {
    let entries: string[] | undefined;
    const { query, calls } = fake([
      (o) =>
        (async function* () {
          entries = readdirSync(o.cwd!);
          yield* answer(GOOD);
        })(),
    ]);
    await finderOf(query, { model: 'opus' }).find(INPUT);
    const o = calls[0]!.options!;
    expect(o.tools).toEqual(['WebSearch', 'WebFetch']);
    for (const t of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'Agent', 'Skill']) expect(o.disallowedTools).toContain(t);
    // a deny wins over the tools list, so neither the two nor a wildcard may be on it
    for (const t of ['*', 'WebSearch', 'WebFetch']) expect(o.disallowedTools).not.toContain(t);
    expect(o).toMatchObject({ model: 'opus', permissionMode: 'default', settingSources: [], mcpServers: {}, strictMcpConfig: true, skills: [], persistSession: false });
    expect(o.resume).toBeUndefined();
    expect(path.dirname(o.cwd!)).toBe(tmpdir());
    expect(entries).toEqual([]);
    expect(existsSync(o.cwd!)).toBe(false);
  });

  it('runs on the saved login: the billed API keys are not passed on', async () => {
    const { query, calls } = fake([answer(GOOD)]);
    await finderOf(query).find(INPUT);
    const env = calls[0]!.options!.env!;
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
  });

  it('refuses to run a session that was given any other tool', async () => {
    const { query } = fake([[init(['WebSearch', 'WebFetch', 'mcp__mail__send']), done(JSON.stringify(GOOD))]]);
    await expect(finderOf(query).find(INPUT)).rejects.toThrow(FinderUnavailableError);
  });

  it('a session that tries another tool gives no answer, which costs this part only', async () => {
    const { query } = fake([[init(), { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }, done(JSON.stringify(GOOD))]]);
    const run = await runFinder(finderOf(query), INPUT);
    expect(run).toMatchObject({ ok: false, error: expect.stringMatching(/tried to call Bash/) });
  });

  it('the agent loop still has every built-in off, search included', async () => {
    const { query, calls } = fake([[{ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }]]);
    const loop = new ClaudeCodeProvider(undefined, query);
    await loop.chat([{ role: 'user', content: 'x' }], []);
    await loop.close();
    const o = calls[0]!.options!;
    expect(o.tools).toEqual([]);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['*', 'WebSearch', 'WebFetch']));
    expect(await o.canUseTool!('WebSearch', {})).toMatchObject({ behavior: 'deny' });
  });
});

describe('every tool call is judged', () => {
  async function gate() {
    const { query, calls } = fake([answer(GOOD)]);
    await finderOf(query).find(INPUT);
    return calls[0]!.options!.canUseTool!;
  }

  it('refuses any other tool, and a URL the web-evidence rules refuse', async () => {
    const can = await gate();
    expect(await can('Read', { file_path: '/etc/passwd' })).toMatchObject({ behavior: 'deny' });
    expect(await can('WebFetch', { url: 'https://10.0.0.1/' })).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/not public/) });
    expect(await can('WebFetch', {})).toMatchObject({ behavior: 'deny' });
    expect(await can('WebFetch', { url: 'https://ok.test/' })).toMatchObject({ behavior: 'allow' });
  });

  it('counts searches and fetches against the budget, parallel calls included', async () => {
    const can = await gate();
    const allowed = async (tool: string, input: Record<string, unknown>, n: number) =>
      (await Promise.all(Array.from({ length: n }, () => can(tool, input)))).filter((r) => r.behavior === 'allow').length;
    expect(await allowed('WebSearch', { query: 'x' }, MAX_SEARCHES + 3)).toBe(MAX_SEARCHES);
    expect(await allowed('WebFetch', { url: 'https://ok.test/' }, MAX_FETCHES + 3)).toBe(MAX_FETCHES);
  });

  it('the real URL rules refuse a loopback address and plain http', async () => {
    const { query, calls } = fake([answer(GOOD)]);
    // keep the session open so its URL check is not closed yet
    const results: unknown[] = [];
    const open: QueryLike = (args) =>
      (async function* () {
        for (const url of ['https://127.0.0.1/', 'https://[::1]/', 'http://93.184.216.34/']) results.push((await args.options!.canUseTool!('WebFetch', { url })).behavior);
        yield* query(args);
      })();
    await new ClaudeCodeFinder({ query: open }).find(INPUT);
    expect(calls).toHaveLength(1);
    expect(results).toEqual(['deny', 'deny', 'deny']);
  });
});

describe('the prompt and the answer', () => {
  it('sends the identity and wanted fields, not the internal ids', async () => {
    const { query, calls } = fake([answer(GOOD)]);
    await finderOf(query).find(INPUT);
    const sent = calls[0]!.prompt + calls[0]!.options!.systemPrompt!;
    for (const s of ['CL21A106KAYNNNE', 'Samsung Electro-Mechanics', 'C15850', '"rated voltage"', 'voltage - rated']) expect(sent).toContain(s);
    for (const s of ['internal-component-id', 'internal-alternate-key']) expect(sent).not.toContain(s);
  });

  it('a refused answer gets one new session carrying the reason and that answer', async () => {
    const { query, calls } = fake([answer({ ...GOOD, voltage: '25V' }), answer(GOOD)]);
    const run = await runFinder(finderOf(query), INPUT);
    expect(run).toEqual({ ok: true, ...GOOD, finder: { provider: 'claude-code', model: 'claude-reported' } });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toMatch(/unknown key\(s\) "voltage"/);
    expect(calls[1]!.prompt).toContain('"voltage":"25V"');
  });

  it("one part's answer never reaches another part's session", async () => {
    const { query, calls } = fake([answer(GOOD)]);
    const f = finderOf(query);
    await f.find(INPUT);
    await f.find({ ...INPUT, component: 'other', mpn: 'OTHER' }, 'why');
    expect(calls[1]!.prompt).not.toContain(SHOP);
  });

  it.each([
    ['bare JSON', JSON.stringify(GOOD)],
    ['a fenced block after prose', `Here {it} is:\n\`\`\`json\n${JSON.stringify(GOOD)}\n\`\`\``],
    ['prose around the object', `I found this. ${JSON.stringify(GOOD)} Done.`],
  ])('reads %s', (_, text) => expect(parseFinderReply(text)).toEqual(GOOD));

  it('returns a reply without JSON as text, for the schema check to refuse', () => expect(parseFinderReply('nothing found')).toBe('nothing found'));
});

describe('failures', () => {
  it.each([
    ['a refused login, without waiting for the retries', [init(), { type: 'system', subtype: 'api_retry', error: 'authentication_failed', error_status: 401 }], /not logged in/],
    ['a usage limit', [init(), { type: 'assistant', error: 'rate_limit' }, { type: 'result', subtype: 'success', is_error: true, result: 'limit reached' }], /usage limit is reached.*limit reached/],
  ])('%s is not an answer about the part', async (_, msgs, why) => {
    const { query, calls } = fake([msgs as QueryMessage[]]);
    const err = await runFinder(finderOf(query), INPUT).catch((e: Error) => e);
    expect(err).toBeInstanceOf(FinderUnavailableError);
    expect((err as Error).message).toMatch(why);
    expect(calls).toHaveLength(1);
  });

  it('a retried rate limit that clears does not stop the session', async () => {
    const { query } = fake([[init(), { type: 'system', subtype: 'api_retry', error: 'rate_limit', error_status: 429 }, done(JSON.stringify(GOOD))]]);
    expect(await finderOf(query).find(INPUT)).toEqual(GOOD);
  });

  it('a missing SDK says how to install it', async () => {
    const importSdk = async () => {
      throw Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' });
    };
    await expect(new ClaudeCodeFinder({ importSdk }).find(INPUT)).rejects.toThrow(/npm i @anthropic-ai\/claude-agent-sdk/);
  });

  it('a session that ends at its turn limit, or hangs, is a failed answer', async () => {
    const limit = fake([[init(), { type: 'result', subtype: 'error_max_turns', is_error: true }]]);
    await expect(finderOf(limit.query).find(INPUT)).rejects.toThrow(/error_max_turns/);
    const hung = fake([
      (o) =>
        (async function* () {
          yield init();
          await new Promise((_, reject) => o.abortController!.signal.addEventListener('abort', () => reject(new Error('aborted'))));
        })(),
    ]);
    await expect(finderOf(hung.query, { timeoutMs: 20 }).find(INPUT)).rejects.toThrow(/no answer within/);
    expect(existsSync(hung.calls[0]!.options!.cwd!)).toBe(false);
  });
});

describe('selectFinder', () => {
  it('claude-code searches, with its model override', () => {
    expect(selectFinder('claude-code').finder?.id).toEqual({ provider: 'claude-code', model: 'default' });
    expect(selectFinder('claude-code:opus').finder?.id).toEqual({ provider: 'claude-code', model: 'opus' });
  });
  it.each(['claude-code:', 'cursor', 'cursor:x', 'claude', 'gpt-5', 'codex', 'compat:x'])('%s has no finder here, and says why', (model) => {
    expect(selectFinder(model)).toMatchObject({ finder: null, why: expect.stringMatching(/model/) });
  });
});

describe('parts verify --web with the Claude Code finder', () => {
  const h = webVerifyHarness();
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  const LIMIT: QueryMessage[] = [init(), { type: 'assistant', error: 'rate_limit' }, { type: 'result', subtype: 'success', is_error: true, result: 'limit' }];

  it('proves the quotes, records the provider and model, tells the session no manifest value, and redacts the transcript', async () => {
    await h.writeManifest([C5()]);
    h.serve('/shop.test/p/C5', fixture('distributor-mlcc.html'));
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-finder-'));
    dirs.push(dir);
    const t = new Transcript(dir);
    const secret = `sk-${'a1'.repeat(12)}`;
    const { query, calls } = fake([[init(), done(`note ${secret}\n\`\`\`json\n${JSON.stringify({ pages: [SHOP] })}\n\`\`\``)]]);
    const res = await h.run(finderOf(query, { record: (type, data) => t.event(type, data) }));
    expect(res.parts[0]).toMatchObject({ status: 'UNCONFIRMED', web: 'WEB-MATCH' });
    expect((await h.record()).records[0]!.lookups[0]!.finder).toEqual({ provider: 'claude-code', model: 'claude-reported' });
    const sent = calls[0]!.prompt + calls[0]!.options!.systemPrompt!;
    for (const v of ['25V', '25 V', '10uF', '10µF', '±10%', 'X5R', 'mlcc', 'bulk', '0805']) expect(sent).not.toContain(v);
    const log = await readFile(t.jsonlPath, 'utf8');
    expect(log.trim().split('\n').map((l) => (JSON.parse(l) as { type: string }).type)).toEqual(['finder-start', 'finder-usage', 'finder-answer']);
    expect(log).not.toContain(secret);
  });

  it('an unavailable finder before any part is a usage error, and writes no record', async () => {
    await h.writeManifest([C5()]);
    const err = await h.run(finderOf(fake([LIMIT]).query)).catch((e: Error) => e);
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as Error).message).toMatch(/could not run.*usage limit/);
    await expect(h.recordText()).rejects.toThrow(/ENOENT/);
  });

  it('a limit reached part way keeps the parts done, leaves the rest for the next run, and asks no more', async () => {
    await h.writeManifest([C5(), R3(), R3({ ref: 'R4', mpn: 'RC0603FR-0722KL', value: '22k' })]);
    const { query, calls } = fake([answer({ pages: [] }), LIMIT]);
    const res = await h.run(finderOf(query));
    expect(calls).toHaveLength(2);
    expect(res.parts.filter((p) => p.skipped === 'quota')).toHaveLength(2);
    expect(res.notes.join()).toMatch(/stopped at .*usage limit/);
    expect((await h.record()).records).toHaveLength(1);
  });

  it('with no finder, the message says why and which provider can search', async () => {
    await h.writeManifest([C5()]);
    const noFinderWhy = (selectFinder('gpt-5') as { why: string }).why;
    await expect(h.run(null, { noFinderWhy })).rejects.toThrow(/"gpt-5" has no search session.*claude-code/);
    await expect(h.run(null, { noFinderWhy, web: false })).rejects.toThrow(/no source to check against.*no configured provider can do the search.*gpt-5/);
    await expect(h.run(finderOf(fake([[]]).query), { web: false })).rejects.toThrow(/claude-code would do the search/);
  });
});
