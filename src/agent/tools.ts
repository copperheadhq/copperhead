import type { CatalogEntry, CatalogSkill } from '../capabilities/index.js';
import { corruptionError } from '../capabilities/helpers.js';
import { flatten, failResult, seal, unavailable, type ToolResult } from './envelope.js';
import { registry } from './registry.js';
import { withRetry, isRateLimit } from '../util/retry.js';
import { MAX_TURN_TIMEOUTS, TurnTimeoutError, withWatchdog } from './recovery.js';
import type { RunContext } from './context.js';
import type { Msg, Provider, Turn } from './types.js';
import { renderUndispatched } from './providers/tool-protocol.js';

export type { RunContext, FinishRequest } from './context.js';
export type { CatalogEntry, CatalogSkill };
export { corruptionError, registry };

export function availableTools(ctx: RunContext): CatalogEntry[] {
  return registry.list(ctx);
}

export interface DispatchOpts {
  provider?: Provider;
  /** Skill sub-run: only these names may dispatch (never `finish`). */
  only?: ReadonlySet<string>;
}

export async function dispatchToolResult(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
  opts: DispatchOpts = {},
): Promise<ToolResult> {
  if (opts.only && !opts.only.has(name)) return unavailable(name, ctx.editsUnlocked, 'not part of this skill');
  const entry = availableTools(ctx).find((e) => e.name === name);
  if (!entry) return unavailable(name, ctx.editsUnlocked);
  try {
    if (entry.kind === 'skill') {
      if (!opts.provider) return failResult('validation', `skill "${name}" requires a provider`, 'diagnostic');
      return await runSkillSubRun({ ctx, skill: entry, args, provider: opts.provider });
    }
    // Unified retry policy (design D10): a thrown 429 backs off through the
    // same withRetry/isRateLimit pair the provider path uses. Typed envelope
    // failures (validation/refusal/unavailable) return, so they never retry;
    // local tool errors are not 429s, so they surface on the first throw.
    return await withRetry(() => entry.handler(ctx, args), { isRetryable: isRateLimit, baseMs: 250 });
  } catch (err) {
    return failResult('exception', `error: ${(err as Error).message}`);
  }
}

export async function dispatchTool(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
  opts: DispatchOpts = {},
): Promise<string> {
  return flatten(await dispatchToolResult(ctx, name, args, opts));
}

export async function runSkillSubRun(opts: {
  ctx: RunContext;
  skill: CatalogSkill;
  args: Record<string, unknown>;
  provider: Provider;
}): Promise<ToolResult> {
  const { ctx, skill, args, provider } = opts;
  // Isolate stateful providers (e.g., Codex threads or session-resumed CLIs) so a nested
  // sub-run starts with an empty session/cursor and cannot corrupt or close the parent's.
  const subProvider = provider.isolated?.() ?? provider;
  const savedFinish = ctx.finishRequest;
  const savedReadOnly = ctx.readOnly;
  const only = new Set(skill.tools.filter((n) => n !== 'finish'));
  // a skill that holds no mutation tool is read-only all through: run_drc
  // in it never writes refilled pours, even on a board the parent run edited
  const catalogHint = new Map(registry.all().map((e) => [e.name, e.viewHint]));
  if (![...only].some((n) => catalogHint.get(n) === 'mutation')) ctx.readOnly = true;
  // a report DRC from an earlier sub-run may predate edits since: each sub-run runs its own
  ctx.reportDrc = null;
  const results: { name: string; result: ToolResult }[] = [];
  const messages: Msg[] = [
    { role: 'system', content: skill.prompt(ctx, args) },
    { role: 'user', content: 'Execute this skill. Use the available tools, then stop when the report is complete.' },
  ];

  try {
    for (let turn = 0; turn < (skill.maxTurns ?? 8); turn++) {
      if (await skill.isComplete(ctx, args, results)) break;
      const tools = registry.list(ctx).filter((e) => e.kind === 'tool' && only.has(e.name)).map((e) => e.schema);
      let res: Turn;
      let timeoutRetries = 0;
      while (true) {
        try {
          // The main loop's watchdog: streamed progress restarts the idle
          // deadline, and turnMaxMs caps a turn that keeps streaming.
          res = await withRetry(
            () =>
              withWatchdog((activity) => subProvider.chat(messages, tools, { onStream: () => activity() }), {
                idleMs: ctx.config.turnTimeoutMs,
                maxMs: ctx.config.turnMaxMs,
                onTimeout: () => subProvider.close?.(),
              }),
            { isRetryable: isRateLimit, baseMs: 250 },
          );
          break;
        } catch (err) {
          // Only a hung turn retries: one stopped at the hard cap is too large,
          // and resending it would only run into the cap again.
          if (err instanceof TurnTimeoutError && err.kind === 'idle' && timeoutRetries++ < MAX_TURN_TIMEOUTS) {
            await ctx.transcript.event('skill-turn-timeout', {
              skill: skill.name,
              kind: err.kind,
              ms: err.ms,
              attempt: timeoutRetries,
            });
            continue;
          }
          throw err;
        }
      }
      messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls });
      // #320, as in the main loop: a reply that invented its own tool results was
      // cut, and the model hears so (a tool-less turn through its nudge)
      if (res.notice) {
        await ctx.transcript.event('fabricated-results', { skill: skill.name, notice: res.notice, discarded: res.discarded ?? null });
      }
      if (!res.toolCalls.length) {
        if (await skill.isComplete(ctx, args, results)) break;
        messages.push({ role: 'user', content: res.nudge ?? 'Continue using tools until the report is complete.' });
        continue;
      }
      for (const call of res.toolCalls) {
        const envelope = await dispatchToolResult(ctx, call.name, call.args, { only });
        results.push({ name: call.name, result: envelope });
        const flat = flatten(envelope);
        await ctx.transcript.event('skill-tool', {
          skill: skill.name,
          name: call.name,
          args: call.args,
          result: flat,
          envelope,
        });
        messages.push({ role: 'tool', toolCallId: call.id, content: flat });
      }
      if (res.notice) messages.push({ role: 'user', content: res.notice });
      // #306, as in the main loop: calls written next to the ones that ran but never
      // dispatched (a tool outside the skill's set, a call a brace short) are named
      // after the real results. A sub-run has no finish, so there is nothing to hold.
      if (res.undispatched) {
        const available = new Set(registry.list(ctx).filter((e) => e.kind === 'tool' && only.has(e.name)).map((e) => e.name));
        await ctx.transcript.event('undispatched-calls', { skill: skill.name, ...res.undispatched });
        messages.push({ role: 'user', content: renderUndispatched(res.undispatched, available, ctx.editsUnlocked) });
      }
    }
  } finally {
    ctx.finishRequest = savedFinish;
    ctx.readOnly = savedReadOnly;
    if (subProvider !== provider) {
      try {
        await subProvider.close?.();
      } catch {
        // best-effort: isolated sub-run provider cleanup must not discard the envelope
      }
    }
  }

  const detail = results.map(({ name, result }) => `${name}:\n${flatten(result)}`).join('\n\n') || 'no tool results';
  const complete = await skill.isComplete(ctx, args, results);
  return seal({
    ok: complete,
    summary: complete ? 'design report' : 'design report incomplete',
    detail,
    viewHint: 'diagnostic',
  });
}
