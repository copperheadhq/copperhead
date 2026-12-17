/**
 * Lifecycle hooks runner.
 * Hooks run outside the agent's tool set, non-blocking with a short timeout,
 * and failures are ignored (spec-gated: hooks observe only).
 */

import { exec } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { HooksUserConfig } from '../config.js';

/** Hook events that can be triggered. */
export type HookEvent = 'turnStart' | 'turnEnd' | 'waitingForInput' | 'sessionEnd';

/** Verification outcome passed to turnEnd hook via environment variable. */
export type VerifyOutcome = 'passed' | 'failed' | 'skipped';

/** Default timeout for hook execution (ms). */
const HOOK_TIMEOUT_MS = 5000;

/**
 * Load hooks from both user-level and repo-level configs.
 * User-level hooks take precedence (override repo-level).
 */
export async function loadHooks(repoRoot: string): Promise<HooksUserConfig | undefined> {
  const configDir = '.copperhead';
  const repoHooksPath = path.join(repoRoot, configDir, 'config.json');
  const userHooksPath = path.join(os.homedir(), configDir, 'config.json');

  let repoHooks: HooksUserConfig | undefined;
  let userHooks: HooksUserConfig | undefined;

  // Load repo-level hooks
  if (existsSync(repoHooksPath)) {
    try {
      const raw = JSON.parse(await readFile(repoHooksPath, 'utf8'));
      repoHooks = sanitizeHooks(raw.hooks);
    } catch {
      // Ignore parse errors
    }
  }

  // Load user-level hooks (takes precedence)
  if (existsSync(userHooksPath)) {
    try {
      const raw = JSON.parse(await readFile(userHooksPath, 'utf8'));
      userHooks = sanitizeHooks(raw.hooks);
    } catch {
      // Ignore parse errors
    }
  }

  // User hooks override repo hooks
  return userHooks ?? repoHooks;
}

/** Sanitize hooks config (same logic as config.ts). */
function sanitizeHooks(raw: unknown): HooksUserConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const out: HooksUserConfig = {
    ...(text(r.turnStart) ? { turnStart: text(r.turnStart)! } : {}),
    ...(text(r.turnEnd) ? { turnEnd: text(r.turnEnd)! } : {}),
    ...(text(r.waitingForInput) ? { waitingForInput: text(r.waitingForInput)! } : {}),
    ...(text(r.sessionEnd) ? { sessionEnd: text(r.sessionEnd)! } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** Context passed to hooks via environment variables. */
export interface HookContext {
  /** The event name (turnStart, turnEnd, waitingForInput, sessionEnd). */
  HOOK_EVENT: HookEvent;
  /** Absolute path to the repo being worked on. */
  HOOK_REPO_ROOT: string;
  /** Verification outcome (only for turnEnd). */
  HOOK_VERIFY_OUTCOME?: VerifyOutcome;
  /** The original request (for turnStart/turnEnd). */
  HOOK_REQUEST?: string;
  /** Number of turns taken (for turnEnd). */
  HOOK_TURNS?: string;
}

/**
 * Run a hook command safely, non-blocking, with timeout.
 * Failures are silently ignored as per spec-gating requirements.
 */
export function runHook(
  command: string | undefined,
  context: HookContext,
  timeoutMs: number = HOOK_TIMEOUT_MS,
): void {
  if (!command) return;

  // Build environment with hook context
  const env = {
    ...process.env,
    HOOK_EVENT: context.HOOK_EVENT,
    HOOK_REPO_ROOT: context.HOOK_REPO_ROOT,
    ...(context.HOOK_VERIFY_OUTCOME ? { HOOK_VERIFY_OUTCOME: context.HOOK_VERIFY_OUTCOME } : {}),
    ...(context.HOOK_REQUEST ? { HOOK_REQUEST: context.HOOK_REQUEST } : {}),
    ...(context.HOOK_TURNS ? { HOOK_TURNS: String(context.HOOK_TURNS) } : {}),
  };

  // Run hook non-blocking, ignore failures
  exec(command, { env, timeout: timeoutMs, windowsHide: true }, (error) => {
    // Silently ignore all errors - hooks are observation-only
    // and should never affect the agent's behavior
  });
}

/**
 * Fire a lifecycle hook event.
 * Convenience wrapper around runHook using hooks from config.
 */
export function fireHook(
  hooks: HooksUserConfig | undefined,
  event: HookEvent,
  repoRoot: string,
  options?: {
    verifyOutcome?: VerifyOutcome;
    request?: string;
    turns?: number;
  },
): void {
  if (!hooks) return;

  const command = hooks[event];
  if (!command) return;

  const context: HookContext = {
    HOOK_EVENT: event,
    HOOK_REPO_ROOT: repoRoot,
    ...(options?.verifyOutcome ? { HOOK_VERIFY_OUTCOME: options.verifyOutcome } : {}),
    ...(options?.request ? { HOOK_REQUEST: options.request } : {}),
    ...(options?.turns !== undefined ? { HOOK_TURNS: String(options.turns) } : {}),
  };

  runHook(command, context);
}