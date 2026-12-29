/**
 * Which finder session the configured model gives (add-part-verification D20).
 * Every provider either searches with its own web search or counts as having
 * none; there is no silent switch to another provider.
 */
import type { Finder } from '../finder.js';
import { ClaudeCodeFinder, type ClaudeCodeFinderOptions } from './claude-code.js';

export type FinderChoice = { finder: Finder } | { finder: null; why: string };

export function selectFinder(model: string, opts: Pick<ClaudeCodeFinderOptions, 'record'> = {}): FinderChoice {
  if (model === 'claude-code') return { finder: new ClaudeCodeFinder(opts) };
  if (model.startsWith('claude-code:')) {
    const id = model.slice('claude-code:'.length);
    if (!id) return { finder: null, why: 'the claude-code model override is empty; use "claude-code" or "claude-code:<model-id>"' };
    return { finder: new ClaudeCodeFinder({ ...opts, model: id }) };
  }
  if (model === 'cursor' || model.startsWith('cursor:')) return { finder: null, why: `the configured model "${model}" runs on cursor, which has no web search copperhead can use` };
  return { finder: null, why: `the configured model "${model}" has no search session in this version` };
}
