import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  withTimeout,
  withWatchdog,
  TurnTimeoutError,
  parseDiagnosis,
  diagnoseStageFailure,
  verifySymbolAvailabilityClaims,
  createFsSymbolLookup,
  transcriptRecordedConstraints,
  formatSymbolContradictions,
  type SymbolLookup,
} from '../src/agent/recovery.js';
import { CachingProvider } from '../src/agent/response-cache.js';
import type { Msg, Provider, ToolSchema, Turn } from '../src/agent/types.js';

function turn(text: string): Turn {
  return { text, toolCalls: [], usage: { inputTokens: 10, outputTokens: 20 } };
}

/** Records how many times chat() actually reached the model. */
class CountingProvider implements Provider {
  readonly name = 'counting';
  calls = 0;
  constructor(private readonly reply: (n: number) => Turn) {}
  async chat(): Promise<Turn> {
    return this.reply(++this.calls);
  }
}

const msgs: Msg[] = [{ role: 'user', content: 'hi' }];
const tools: ToolSchema[] = [];

describe('withTimeout (turn watchdog)', () => {
  it('returns the value when the call finishes in time', async () => {
    expect(await withTimeout(() => Promise.resolve(42), 1000)).toBe(42);
  });

  it('rejects with TurnTimeoutError and fires onTimeout when the deadline passes', async () => {
    let cleaned = false;
    const hang = new Promise<number>(() => {}); // never resolves
    await expect(withTimeout(() => hang, 30, () => { cleaned = true; })).rejects.toBeInstanceOf(TurnTimeoutError);
    expect(cleaned).toBe(true);
  });

  it('disables the watchdog when ms <= 0 (awaits the call)', async () => {
    expect(await withTimeout(() => Promise.resolve('ok'), 0)).toBe('ok');
  });
});

describe('withWatchdog (inactivity deadline + hard cap)', () => {
  const hang = () => new Promise<never>(() => {});

  it('keeps a call alive past idleMs while it reports activity', async () => {
    const slow = (activity: () => void) =>
      new Promise<string>((resolve) => {
        const tick = setInterval(activity, 20);
        setTimeout(() => {
          clearInterval(tick);
          resolve('done');
        }, 300);
      });
    expect(await withWatchdog(slow, { idleMs: 100 })).toBe('done');
  });

  it('gives a call that reports no activity idleMs as a plain deadline', async () => {
    let cleaned = false;
    const err = await withWatchdog(hang, { idleMs: 50, onTimeout: () => { cleaned = true; } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TurnTimeoutError);
    expect((err as TurnTimeoutError).kind).toBe('idle');
    expect(cleaned).toBe(true);
  });

  it('fires the idle deadline once progress stops', async () => {
    const start = Date.now();
    let tick: ReturnType<typeof setInterval> | undefined;
    const stalls = (activity: () => void) => {
      tick = setInterval(activity, 20);
      setTimeout(() => clearInterval(tick), 150); // progress, then silence
      return hang();
    };
    const err = await withWatchdog(stalls, { idleMs: 80 }).catch((e: unknown) => e);
    clearInterval(tick);
    expect((err as TurnTimeoutError).kind).toBe('idle');
    expect(Date.now() - start).toBeGreaterThanOrEqual(200);
  });

  it('stops a call at the hard cap however much activity it reports', async () => {
    let cleaned = false;
    let tick: ReturnType<typeof setInterval> | undefined;
    const streamsForever = (activity: () => void) => {
      tick = setInterval(activity, 10);
      return hang();
    };
    const err = await withWatchdog(streamsForever, {
      idleMs: 60,
      maxMs: 150,
      onTimeout: () => {
        cleaned = true;
      },
    }).catch((e: unknown) => e);
    clearInterval(tick);
    expect(err).toBeInstanceOf(TurnTimeoutError);
    expect((err as TurnTimeoutError).kind).toBe('max');
    expect((err as TurnTimeoutError).ms).toBe(150);
    expect(cleaned).toBe(true);
  });

  it('settles on the timeout even when onTimeout rejects the call synchronously', async () => {
    // A provider whose close() rejects its in-flight call at once (a plain,
    // non-async chat) must still surface TurnTimeoutError, not the teardown error.
    let rejectCall!: (e: Error) => void;
    const call = () =>
      new Promise<never>((_, reject) => {
        rejectCall = reject;
      });
    const err = await withWatchdog(call, { idleMs: 30, onTimeout: () => rejectCall(new Error('closed')) }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TurnTimeoutError);
  });

  it('never caps a call that has reported no progress: its idle deadline alone applies', async () => {
    const err = await withWatchdog(hang, { idleMs: 200, maxMs: 100 }).catch((e: unknown) => e);
    expect((err as TurnTimeoutError).kind).toBe('idle');
    expect((err as TurnTimeoutError).ms).toBe(200);
  });

  it('with the idle deadline off, does not cap a call that stays silent', async () => {
    const quiet = () => new Promise<string>((resolve) => setTimeout(() => resolve('done'), 250));
    expect(await withWatchdog(quiet, { idleMs: 0, maxMs: 100 })).toBe('done');
  });

  it('trips the cap as soon as progress arrives after the cap has come due', async () => {
    let progressed = false;
    const lateStarter = (activity: () => void) => {
      setTimeout(() => {
        progressed = true;
        activity();
      }, 150);
      return hang();
    };
    const err = await withWatchdog(lateStarter, { idleMs: 0, maxMs: 50 }).catch((e: unknown) => e);
    expect((err as TurnTimeoutError).kind).toBe('max');
    expect(progressed, 'the cap waited for the first progress rather than firing at 50 ms').toBe(true);
  });

  it('never caps a streaming call below its idle deadline', async () => {
    let tick: ReturnType<typeof setInterval> | undefined;
    const streams = (activity: () => void) => {
      tick = setInterval(activity, 10);
      return hang();
    };
    const err = await withWatchdog(streams, { idleMs: 150, maxMs: 50 }).catch((e: unknown) => e);
    clearInterval(tick);
    expect((err as TurnTimeoutError).kind).toBe('max');
    expect((err as TurnTimeoutError).ms).toBe(150);
  });

  it('disables both limits when <= 0', async () => {
    expect(await withWatchdog(async () => 'ok', { idleMs: 0, maxMs: 0 })).toBe('ok');
  });
});

describe('parseDiagnosis', () => {
  it('parses a retry verdict with guidance, even wrapped in prose', async () => {
    const d = parseDiagnosis('Sure — here is my call:\n{"verdict":"retry","reason":"dropped edit","guidance":"apply the edit"}\ndone');
    expect(d.verdict).toBe('retry');
    expect(d.reason).toBe('dropped edit');
    expect(d.guidance).toBe('apply the edit');
  });

  it('parses an abort verdict and ignores guidance', () => {
    const d = parseDiagnosis('{"verdict":"abort","reason":"missing inputs","guidance":"n/a"}');
    expect(d.verdict).toBe('abort');
    expect(d.guidance).toBeUndefined();
  });

  it('fails safe to abort on non-JSON or missing verdict', () => {
    expect(parseDiagnosis('no json here').verdict).toBe('abort');
    expect(parseDiagnosis(null).verdict).toBe('abort');
    expect(parseDiagnosis('{"reason":"x"}').verdict).toBe('abort');
  });
});

describe('diagnoseStageFailure', () => {
  it('asks the model with no tools and returns the parsed verdict', async () => {
    let sawTools: ToolSchema[] | undefined;
    const provider: Provider = {
      name: 'fake',
      async chat(_m, t) {
        sawTools = t;
        return turn('{"verdict":"retry","reason":"looks transient","guidance":"try again"}');
      },
    };
    const d = await diagnoseStageFailure(provider, {
      stageName: 'schematic',
      stageGoal: 'build it',
      failure: 'contract not met',
      excerpt: '[assistant] ...',
      attempt: 1,
      maxAttempts: 3,
    });
    expect(d.verdict).toBe('retry');
    expect(sawTools).toEqual([]); // diagnosis is a tool-less turn
  });

  it('fails safe to abort when the provider throws', async () => {
    const provider: Provider = {
      name: 'boom',
      async chat() {
        throw new Error('no key');
      },
    };
    const d = await diagnoseStageFailure(provider, {
      stageName: 's', stageGoal: 'g', failure: 'f', excerpt: '', attempt: 1, maxAttempts: 2,
    });
    expect(d.verdict).toBe('abort');
  });
});

describe('CachingProvider', () => {
  it('caches a response and replays it (no second model call), reporting zero usage', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-cache-'));
    try {
      const inner = new CountingProvider(() => turn('answer'));
      const cached = new CachingProvider(inner, dir);
      const first = await cached.chat(msgs, tools);
      const second = await cached.chat(msgs, tools);
      expect(first.text).toBe('answer');
      expect(second.text).toBe('answer');
      expect(inner.calls).toBe(1); // second served from cache
      expect(second.usage).toEqual({ inputTokens: 0, outputTokens: 0 }); // replay costs nothing
      expect(existsSync(path.join(dir, '.gitignore'))).toBe(true); // cache stays out of git
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('misses (calls the model again) when the conversation differs', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-cache-'));
    try {
      const inner = new CountingProvider((n) => turn(`answer ${n}`));
      const cached = new CachingProvider(inner, dir);
      await cached.chat(msgs, tools);
      await cached.chat([{ role: 'user', content: 'different' }], tools);
      expect(inner.calls).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not replay entries cached before the fabricated-result cut for text-protocol providers (#320)', async () => {
    // A turn cached before #320 can hold tool calls planned after a result the model
    // invented. The key for claude-code and cursor now carries the protocol version, so
    // such an entry is never found; an openai entry keeps its old key and still replays.
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-cache-'));
    try {
      const legacyKey = (name: string) =>
        createHash('sha256').update(JSON.stringify({ model: name, messages: msgs, tools: tools.map((t) => t.name) })).digest('hex');
      for (const name of ['claude-code', 'openai']) {
        await writeFile(path.join(dir, `${legacyKey(name)}.json`), JSON.stringify({ ...turn('legacy'), toolCalls: [{ id: 'x', name: 'edit_file', args: {} }] }), 'utf8');
      }
      let ccCalls = 0;
      let oaCalls = 0;
      const cc = new CachingProvider({ name: 'claude-code', chat: async () => (ccCalls++, turn('fresh')) }, dir);
      const oa = new CachingProvider({ name: 'openai', chat: async () => (oaCalls++, turn('fresh')) }, dir);
      const ccTurn = await cc.chat(msgs, tools);
      const oaTurn = await oa.chat(msgs, tools);
      expect(ccCalls).toBe(1); // the legacy entry is not found: the model is called
      expect(ccTurn.text).toBe('fresh');
      expect(oaCalls).toBe(0); // an openai entry keeps its key and replays as before
      expect(oaTurn.text).toBe('legacy');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not share cached turns across compat endpoints with the same model id', async () => {
    // A model id like "compat:llama-3.1-8b-instant" is not unique across hosts
    // (Groq, OpenRouter, etc. all serve overlapping model ids), so two
    // providers pointed at different endpoints must never replay each other's
    // cached turns even though modelId matches.
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-cache-'));
    try {
      const groq = new CountingProvider(() => turn('groq answer'));
      const openrouter = new CountingProvider(() => turn('openrouter answer'));
      const cachedGroq = new CachingProvider(
        groq, dir, undefined, 'compat:llama-3.1-8b-instant', 'https://api.groq.com/openai/v1',
      );
      const cachedOpenrouter = new CachingProvider(
        openrouter, dir, undefined, 'compat:llama-3.1-8b-instant', 'https://openrouter.ai/api/v1',
      );
      const first = await cachedGroq.chat(msgs, tools);
      const second = await cachedOpenrouter.chat(msgs, tools);
      expect(first.text).toBe('groq answer');
      expect(second.text).toBe('openrouter answer'); // not replayed from groq's cache entry
      expect(groq.calls).toBe(1);
      expect(openrouter.calls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('hits a pre-upgrade cache entry for a non-compat model (key shape unchanged)', async () => {
    // Before baseURL existed in the key, a non-compat entry hashed exactly
    // {model, messages, tools}. Writing a file under that same hash and
    // confirming a fresh CachingProvider (no baseURL) still hits it proves the
    // key is byte-identical post-upgrade, so existing users' caches are not
    // stranded on the first run after upgrading.
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-cache-'));
    try {
      const preUpgradeKey = createHash('sha256')
        .update(JSON.stringify({ model: 'gpt-5', messages: msgs, tools: tools.map((t) => t.name) }))
        .digest('hex');
      await writeFile(
        path.join(dir, `${preUpgradeKey}.json`),
        JSON.stringify(turn('pre-upgrade cached answer')),
        'utf8',
      );
      const inner = new CountingProvider(() => turn('fresh answer'));
      const cached = new CachingProvider(inner, dir, undefined, 'gpt-5'); // no baseURL: non-compat
      const result = await cached.chat(msgs, tools);
      expect(result.text).toBe('pre-upgrade cached answer');
      expect(inner.calls).toBe(0); // served from the pre-upgrade entry, not re-called
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const symEntry = (name: string): string =>
  `  (symbol "${name}" (pin_names (offset 0))
    (symbol "${name}_1_1"
      (pin passive line (at 0 0 0) (length 1.27) (name "~") (number "1"))
    )
  )`;
const symLib = (...names: string[]): string =>
  `(kicad_symbol_lib (version 20251024) (generator test)\n${names.map(symEntry).join('\n')}\n)`;

describe('verifySymbolAvailabilityClaims (#197)', () => {
  let symDir: string;

  beforeAll(async () => {
    symDir = await mkdtemp(path.join(tmpdir(), 'copperhead-refusal-syms-'));
    await writeFile(path.join(symDir, 'Audio.kicad_sym'), symLib('TLV320AIC23BPW', 'TLV320AIC3100'), 'utf8');
    await writeFile(path.join(symDir, 'Isolator.kicad_sym'), symLib('TLP127', 'TLP130', 'TLP131'), 'utf8');
    await writeFile(path.join(symDir, 'Driver_LED.kicad_sym'), symLib('TPS61165DBV'), 'utf8');
    await writeFile(path.join(symDir, 'Device.kicad_sym'), symLib('R', 'C', 'R_Small_Derived', 'RotaryEncoder_Switch'), 'utf8');
    await writeFile(path.join(symDir, 'CopperAmp.kicad_sym'), symLib('OpAmp', 'OpAmpIN'), 'utf8');
    await writeFile(path.join(symDir, 'CopperMCU.kicad_sym'), symLib('MCU8'), 'utf8');
    await writeFile(path.join(symDir, 'Custom-Parts.RF.kicad_sym'), symLib('LNA_Frontend'), 'utf8');
  });

  afterAll(async () => {
    await rm(symDir, { recursive: true, force: true }).catch(() => {});
  });

  it('contradicts a refusal claiming an installed lib_id does not exist', async () => {
    const check = await verifySymbolAvailabilityClaims(
      'VERIFIED ABSENT: Audio:TLV320AIC23BPW does not exist on this machine.',
      { dirs: [symDir] },
    );
    expect(check.contradictions).toHaveLength(1);
    expect(check.contradictions[0]).toMatchObject({
      claim: 'Audio:TLV320AIC23BPW',
      kind: 'resolves',
      available: ['Audio:TLV320AIC23BPW'],
    });
    expect(check.contradictions[0]!.detail).toContain('Audio:TLV320AIC23BPW resolves on this machine');
  });

  it('contradicts truncated lib_ids whose libraries exist and yield real candidates', async () => {
    const check = await verifySymbolAvailabilityClaims(
      'Cannot draft schematic: Audio:TLV320 and Isolator:TLP are missing from the installed libraries.',
      { dirs: [symDir] },
    );
    expect(check.contradictions).toHaveLength(2);
    expect(check.contradictions[0]).toMatchObject({
      claim: 'Audio:TLV320',
      kind: 'library-candidates',
    });
    expect(check.contradictions[0]!.available).toContain('Audio:TLV320AIC23BPW');
    expect(check.contradictions[1]).toMatchObject({
      claim: 'Isolator:TLP',
      kind: 'library-candidates',
    });
    expect(check.contradictions[1]!.available).toEqual(
      expect.arrayContaining(['Isolator:TLP127', 'Isolator:TLP130', 'Isolator:TLP131']),
    );
  });

  it('contradicts a wrong-library lib_id when the part is installed in another library', async () => {
    const check = await verifySymbolAvailabilityClaims(
      'Regulator_Switching:TPS61165 is not installed anywhere on this host.',
      { dirs: [symDir] },
    );
    expect(check.contradictions).toHaveLength(1);
    expect(check.contradictions[0]).toMatchObject({
      claim: 'Regulator_Switching:TPS61165',
      kind: 'found-elsewhere',
      available: ['Driver_LED:TPS61165DBV'],
    });
  });

  it('contradicts library-only absence claims and prioritizes part hints from the refusal', async () => {
    const check = await verifySymbolAvailabilityClaims(
      'Reduced symbol library: the Audio and Isolator libraries [are] entirely missing on this machine (wanted TLV320AIC23BPW and TLP127).',
      { dirs: [symDir] },
    );
    expect(check.contradictions.map((c) => c.kind)).toEqual(['library-exists', 'library-exists']);
    expect(check.contradictions[0]!.available).toContain('Audio:TLV320AIC23BPW');
    expect(check.contradictions[1]!.available).toContain('Isolator:TLP127');
  });

  it('contradicts bare symbol absence claims when an exact symbol name is installed', async () => {
    const check = await verifySymbolAvailabilityClaims(
      'Every symbol suggestion probed (TLV320AIC23BPW, TLP127) does not exist in any library.',
      { dirs: [symDir] },
    );
    const available = check.contradictions.flatMap((c) => c.available);
    expect(available).toContain('Audio:TLV320AIC23BPW');
    expect(available).toContain('Isolator:TLP127');
  });

  it('returns no contradiction for a genuine environmental gap where cited lib_ids and libraries do not exist', async () => {
    const check = await verifySymbolAvailabilityClaims(
      'Optoisolator:TLP9999QQ is not installed, and the Proprietary_RF and Vendor_Codec libraries are missing.',
      { dirs: [symDir] },
    );
    expect(check.contradictions).toEqual([]);
  });

  it('does not treat a genuinely absent symbol inside an installed library as a library-absence contradiction', async () => {
    const inClause = await verifySymbolAvailabilityClaims(
      'Audio:TLV320AIC3204 does not exist in the Audio library.',
      { dirs: [symDir] },
    );
    expect(inClause.contradictions).toEqual([]);

    const lacksClause = await verifySymbolAvailabilityClaims(
      'The Audio library lacks TLV320AIC3204.',
      { dirs: [symDir] },
    );
    expect(lacksClause.contradictions).toEqual([]);
  });

  it('leaves non-symbol failures, electrical budget refusals, and contrastive resolving clauses untouched', async () => {
    let queried = false;
    const spyLookup: SymbolLookup = {
      installedLibraries: async () => {
        queried = true;
        return new Map([['Device', '/fake/Device.kicad_sym']]);
      },
      resolveSymbol: async () => ({ status: 'no-library' }),
      librarySymbols: async () => null,
      searchSymbols: async () => [],
    };

    expect(await verifySymbolAvailabilityClaims('', { lookup: spyLookup })).toEqual({ contradictions: [] });
    expect(
      await verifySymbolAvailabilityClaims(
        'No relay meets protection.precharge_bypass >= 16 A; best candidate G5Q-1A4 relay is 6 A (see create.ts:311).',
        { lookup: spyLookup },
      ),
    ).toEqual({ contradictions: [] });
    expect(queried).toBe(false);

    // Contrastive clause: Device:R is acknowledged as resolving, while Optoisolator:TLP9999QQ is genuinely missing.
    const contrastive = await verifySymbolAvailabilityClaims(
      'Device:R resolves cleanly, while Optoisolator:TLP9999QQ is missing on this machine.',
      { dirs: [symDir] },
    );
    expect(contrastive.contradictions).toEqual([]);
  });

  it('handles partial false claims, case/format variations, separator nicknames, and bullet lists', async () => {
    const partial = await verifySymbolAvailabilityClaims(
      'Missing symbols: `Optoisolator:TLP9999QQ` and `audio:tlv320aic23bpw`.',
      { dirs: [symDir] },
    );
    expect(partial.contradictions).toHaveLength(1);
    expect(partial.contradictions[0]).toMatchObject({
      claim: 'audio:tlv320aic23bpw',
      kind: 'resolves',
      available: ['Audio:TLV320AIC23BPW'],
    });

    const bullets = await verifySymbolAvailabilityClaims(
      [
        'Refusing stage 4 because these symbols and libraries are unavailable:',
        '- Custom-Parts.RF:LNA_Frontend.',
        '- Audio.kicad_sym:TLV320AIC3100',
        '- Isolator.kicad_sym',
      ].join('\n'),
      { dirs: [symDir] },
    );
    expect(bullets.contradictions.flatMap((c) => c.available)).toEqual(
      expect.arrayContaining([
        'Custom-Parts.RF:LNA_Frontend',
        'Audio:TLV320AIC3100',
        'Isolator:TLP127',
      ]),
    );
  });

  it('operates purely offline against an injected in-memory SymbolLookup and degrades cleanly on empty libraries', async () => {
    const fakeLookup: SymbolLookup = {
      installedLibraries: async () => new Map([['Sensor_Motion', 'mem://Sensor_Motion']]),
      resolveSymbol: async (id) =>
        id === 'Sensor_Motion:ICM-42688-P'
          ? { status: 'ok', pins: [{ number: '1', name: 'VDD', type: 'power_in' }], units: 1 }
          : { status: 'no-symbol', candidates: ['ICM-42688-P'] },
      librarySymbols: async (lib) => (lib === 'Sensor_Motion' ? { lib: 'Sensor_Motion', symbols: ['ICM-42688-P'] } : null),
      searchSymbols: async () => ['Sensor_Motion:ICM-42688-P'],
    };

    const res = await verifySymbolAvailabilityClaims('Sensor_Motion:ICM-42688-P is missing.', { lookup: fakeLookup });
    expect(res.contradictions).toHaveLength(1);
    expect(res.contradictions[0]!.available).toEqual(['Sensor_Motion:ICM-42688-P']);

    const disabled = await verifySymbolAvailabilityClaims('Sensor_Motion:ICM-42688-P is missing.', { lookup: null });
    expect(disabled.contradictions).toEqual([]);

    const emptyDir = await mkdtemp(path.join(tmpdir(), 'copperhead-empty-syms-'));
    try {
      expect(await verifySymbolAvailabilityClaims('Device:R is missing.', { dirs: [emptyDir] })).toEqual({
        contradictions: [],
      });
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('extracts record_constraint claims from a transcript and formats retry contradiction guidance', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-tr-'));
    try {
      const lines = [
        JSON.stringify({
          type: 'tool',
          data: {
            name: 'record_constraint',
            args: {
              key: 'env.reduced_symbols',
              value: 'VERIFIED ABSENT: Audio and Isolator libraries missing; Audio:TLV320AIC23BPW does not exist',
              source: 'docs/SUBSYSTEMS.md',
              affects: [],
            },
          },
        }),
        JSON.stringify({ type: 'assistant', data: { text: 'refusing' } }),
      ];
      await writeFile(path.join(dir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');
      const recorded = await transcriptRecordedConstraints(dir);
      expect(recorded).toEqual([
        {
          key: 'env.reduced_symbols',
          text: 'VERIFIED ABSENT: Audio and Isolator libraries missing; Audio:TLV320AIC23BPW does not exist',
        },
      ]);
      const check = await verifySymbolAvailabilityClaims(recorded[0]!.text, { dirs: [symDir] });
      const formatted = formatSymbolContradictions(check.contradictions, ['env.reduced_symbols']);
      expect(formatted).toContain('Audio:TLV320AIC23BPW resolves on this machine');
      expect(formatted).toContain('Isolator:TLP127');
      expect(formatted).toContain('env.reduced_symbols');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('catches "there is no <Lib> library" and contracted/colon absence forms while ignoring electrical, feature, rating, variant, and library-coverage deficiencies', async () => {
    const thereIsNo = await verifySymbolAvailabilityClaims('Refusing because there is no Audio library installed.', {
      dirs: [symDir],
    });
    expect(thereIsNo.contradictions).toHaveLength(1);
    expect(thereIsNo.contradictions[0]).toMatchObject({
      claim: 'Audio',
      kind: 'library-exists',
    });

    const bareNoLocative = await verifySymbolAvailabilityClaims(
      'There is no Audio:TLV320AIC23BPW in stock libraries, and found no Isolator:TLP127 on this machine.',
      { dirs: [symDir] },
    );
    expect(bareNoLocative.contradictions.map((c) => c.claim)).toEqual(['Audio:TLV320AIC23BPW', 'Isolator:TLP127']);

    const contracted = await verifySymbolAvailabilityClaims("Device:R isn't installed.", { dirs: [symDir] });
    expect(contracted.contradictions).toHaveLength(1);
    expect(contracted.contradictions[0]).toMatchObject({ claim: 'Device:R', kind: 'resolves' });

    const colonNotFound = await verifySymbolAvailabilityClaims('Device:R: not found', { dirs: [symDir] });
    expect(colonNotFound.contradictions).toHaveLength(1);
    expect(colonNotFound.contradictions[0]).toMatchObject({ claim: 'Device:R', kind: 'resolves' });

    const bareContracted = await verifySymbolAvailabilityClaims('Symbols for R_Small_Derived aren\'t installed.', {
      dirs: [symDir],
    });
    expect(bareContracted.contradictions).toHaveLength(1);
    expect(bareContracted.contradictions[0]).toMatchObject({
      claim: 'R_Small_Derived',
      available: ['Device:R_Small_Derived'],
    });

    const barePurposeClaimedMissing = await verifySymbolAvailabilityClaims(
      'There is no symbol for R_Small_Derived to replace TLP9999QQ.',
      { dirs: [symDir] },
    );
    expect(barePurposeClaimedMissing.contradictions).toHaveLength(1);
    expect(barePurposeClaimedMissing.contradictions[0]).toMatchObject({
      claim: 'R_Small_Derived',
      available: ['Device:R_Small_Derived'],
    });

    for (const genuineDoesNotExist of [
      'Device:R does not exist.',
      'Device:R does not exist in the library.',
      'Device:R does not exist on this machine.',
      'Device:R does not exist (probed)',
      'Device:R does not exist (checked twice)',
    ]) {
      const res = await verifySymbolAvailabilityClaims(genuineDoesNotExist, { dirs: [symDir] });
      expect(res.contradictions, `expected contradiction for: ${genuineDoesNotExist}`).toHaveLength(1);
      expect(res.contradictions[0]).toMatchObject({ claim: 'Device:R', kind: 'resolves' });
    }

    const plainLibBullets = await verifySymbolAvailabilityClaims(
      'Missing libraries:\n- CopperAmp (verified absent)\n- Device',
      {
        dirs: [symDir],
      },
    );
    expect(plainLibBullets.contradictions.map((c) => `${c.kind}:${c.claim}`)).toEqual([
      'library-exists:CopperAmp',
      'library-exists:Device',
    ]);

    const genuineMissingLibBullets = await verifySymbolAvailabilityClaims('Missing libraries:\n- NonexistentLib', {
      dirs: [symDir],
    });
    expect(genuineMissingLibBullets.contradictions).toEqual([]);

    const nonAbsencePhrasings = [
      'Audio:TLV320AIC23BPW lacks the 24 GPIO required',
      'Audio:TLV320AIC23BPW is missing two of the required UARTs',
      'Audio:TLV320AIC23BPW without the 24 channels required',
      'Audio:TLV320AIC23BPW unavailable in a 36 V rating',
      'Driver_LED:TPS61165DBV quiescent current 55 uA is not supported by the budget',
      'Driver_LED:TPS61165DBV is not supported by the sleep budget and a human must pick a part',
      'The Audio library is missing a rail-to-rail part',
      'Device:R missing derating margin',
      'There is no Device:R variant with 0.1% tolerance.',
      'Found no Audio:TLV320AIC23BPW variant under 10 uA.',
      'No Audio:TLV320AIC23BPW grade meets 36 V.',
      'No Audio library part meets 36 V.',
      "Device:R isn't supported by the budget.",
      "Device:R isn't available in a 36 V rating.",
      'Device:R: lacks 24 GPIO',
      'Device:R does not exist in a 0.1% tolerance variant',
      'Device:R does not exist at 36 V',
      'Device:R does not exist with 0.1% tolerance',
      'Device:R cannot be found in a 36 V grade',
      'Device:R is not installed in a 0.1% tolerance version',
      'Symbol R_Small_Derived does not exist in a 0.1% tolerance variant',
      'There is no symbol for TLP9999QQ to replace R_Small_Derived',
      'There is no symbol for TLP9999QQ to replace TLV320AIC23BPW',
      'Missing symbol TLP9999QQ instead of R_Small_Derived',
      'Cannot find symbol for TLP9999QQ rather than TLV320AIC23BPW',
      'Missing libraries:\n- CopperAmp lacks a rail-to-rail part',
      'Unavailable libraries:\n- CopperAmp (lacks a rail-to-rail part)',
      'CopperMCU:MCU8 is unavailable (55 uA quiescent exceeds the 10 uA budget).',
      'CopperMCU:MCU8 is missing (only 8 GPIO vs 24 required).',
      'CopperMCU:MCU8 is not available (rated 18 V, need 36 V).',
      'no CopperMCU:MCU8 (it draws 55 uA)',
      'symbols are installed for R_Small_Derived, but its 0.25 W rating is below the 1 W required',
      'The required symbols are present (R_Small_Derived) yet the part exceeds the 10 uA budget',
      'All required symbols are installed (R_Small_Derived)',
      'The R_Small_Derived symbol is installed, and TLP9999QQ symbol is not installed',
      'Device:R is installed and present on this machine',
      'The Audio library is installed, present, and found on this machine',
    ];
    for (const phrase of nonAbsencePhrasings) {
      const res = await verifySymbolAvailabilityClaims(phrase, { dirs: [symDir] });
      expect(res.contradictions, `expected no symbol-absence contradiction for: ${phrase}`).toEqual([]);
    }
  });

  it('bounds scanning to linear time on 60 KB adversarial inputs (< 100 ms)', async () => {
    const start = performance.now();
    const res1 = await verifySymbolAvailabilityClaims(`${'a'.repeat(60_000)} missing`, { dirs: [symDir] });
    const res2 = await verifySymbolAvailabilityClaims(`${'foo, '.repeat(2_000)}library is missing`, { dirs: [symDir] });
    const res3 = await verifySymbolAvailabilityClaims(`${'Foo:Bar, '.repeat(1_500)}Foo:Bar lacks 24 GPIO`, {
      dirs: [symDir],
    });
    const elapsedMs = performance.now() - start;
    expect(res1.contradictions).toEqual([]);
    expect(res2.contradictions).toEqual([]);
    expect(res3.contradictions).toEqual([]);
    expect(elapsedMs).toBeLessThan(100);
  });

  it('caches the installed-library directory scan once per createFsSymbolLookup instance', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-lookup-cache-'));
    try {
      await writeFile(path.join(dir, 'Audio.kicad_sym'), symLib('TLV320AIC23BPW'), 'utf8');
      const lookup = await createFsSymbolLookup([dir]);
      expect(lookup).not.toBeNull();
      // Add a second library after lookup creation; all methods reuse the single initial directory scan.
      await writeFile(path.join(dir, 'LateAdded.kicad_sym'), symLib('LATE9000'), 'utf8');
      expect((await lookup!.installedLibraries()).has('LateAdded')).toBe(false);
      expect(await lookup!.librarySymbols('LateAdded')).toBeNull();
      expect(await lookup!.resolveSymbol('LateAdded:LATE9000')).toEqual({ status: 'no-library' });
      expect(await lookup!.searchSymbols('LATE9000')).toEqual([]);
      expect((await lookup!.resolveSymbol('Audio:TLV320AIC23BPW')).status).toBe('ok');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
