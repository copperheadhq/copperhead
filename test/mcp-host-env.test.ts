import { describe, it, expect } from 'vitest';
import { normalizeHostEnv, defaultMcpRepo, isUnexpandedPlaceholder } from '../src/mcp/host-env.js';
import { resolveModel } from '../src/config.js';

/**
 * Host-supplied configuration (stabilize-mcp-distribution D7). Each test runs
 * on its own env object, never on process.env, so the cases cannot leak into
 * one another or into the suite.
 */

describe('unexpanded placeholders are treated as unset', () => {
  it('recognizes a bare ${…} reference and nothing else', () => {
    expect(isUnexpandedPlaceholder('${user_config.openai_api_key}')).toBe(true);
    expect(isUnexpandedPlaceholder('${CLAUDE_PROJECT_DIR}')).toBe(true);
    expect(isUnexpandedPlaceholder(' ${X} ')).toBe(true);
    expect(isUnexpandedPlaceholder('sk-real-key')).toBe(false);
    expect(isUnexpandedPlaceholder('/work/${board}')).toBe(false);
    expect(isUnexpandedPlaceholder('')).toBe(false);
    expect(isUnexpandedPlaceholder(undefined)).toBe(false);
  });

  it('deletes a placeholder key, so it is not counted as a credential (spec: a placeholder key is not a credential)', () => {
    const env: NodeJS.ProcessEnv = { COPPERHEAD_HOST_OPENAI_API_KEY: '${user_config.openai_api_key}' };
    const report = normalizeHostEnv(env);
    expect(env).toEqual({});
    expect(report.scrubbed).toEqual(['COPPERHEAD_HOST_OPENAI_API_KEY']);
    expect(() => resolveModel(undefined, {}, env)).toThrow(/no model configured/);
  });

  it('deletes a placeholder in a standard variable too', () => {
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: '${OPENAI_API_KEY}', ANTHROPIC_API_KEY: 'sk-ant-real' };
    normalizeHostEnv(env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-real' });
    // One real credential left, so resolution is not ambiguous.
    expect(resolveModel(undefined, {}, env).source).toBe('anthropic-key');
  });
});

describe('COPPERHEAD_HOST_* values take precedence only when non-empty', () => {
  it('promotes a host-supplied key over the standard name (spec: a host-supplied key is used)', () => {
    const env: NodeJS.ProcessEnv = { COPPERHEAD_HOST_ANTHROPIC_API_KEY: 'sk-ant-from-host' };
    const report = normalizeHostEnv(env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-from-host' });
    expect(report.promoted).toEqual(['ANTHROPIC_API_KEY']);
  });

  it('overrides a shell value the user also exported, because the host option is the explicit choice', () => {
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'sk-shell', COPPERHEAD_HOST_OPENAI_API_KEY: 'sk-host' };
    normalizeHostEnv(env);
    expect(env.OPENAI_API_KEY).toBe('sk-host');
  });

  it('leaves the shell key alone when the host option is empty (spec: an empty host value keeps the shell key)', () => {
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'sk-shell', COPPERHEAD_HOST_OPENAI_API_KEY: '' };
    normalizeHostEnv(env);
    expect(env).toEqual({ OPENAI_API_KEY: 'sk-shell' });
    expect(resolveModel(undefined, {}, env).source).toBe('openai-key');
  });

  it('carries a host-chosen model', () => {
    const env: NodeJS.ProcessEnv = { COPPERHEAD_HOST_MODEL: 'claude-code', COPPERHEAD_MODEL: 'gpt-5' };
    normalizeHostEnv(env);
    expect(resolveModel(undefined, {}, env)).toEqual({ model: 'claude-code', source: 'env' });
  });

  it('never leaves a host copy of a key behind, and reports names, not values', () => {
    const env: NodeJS.ProcessEnv = { COPPERHEAD_HOST_OPENAI_API_KEY: 'sk-secret-value' };
    const report = normalizeHostEnv(env);
    expect(Object.keys(env)).toEqual(['OPENAI_API_KEY']);
    expect(JSON.stringify(report)).not.toContain('sk-secret-value');
  });
});

describe('the default repo for copperhead mcp', () => {
  it('uses the host project directory when one is set (spec: a plugin host project directory is used)', () => {
    expect(defaultMcpRepo({ CLAUDE_PROJECT_DIR: '/work/board' }, '/')).toBe('/work/board');
  });

  it('falls back to cwd when it is unset, empty, or an unexpanded placeholder', () => {
    expect(defaultMcpRepo({}, '/cwd')).toBe('/cwd');
    expect(defaultMcpRepo({ CLAUDE_PROJECT_DIR: '  ' }, '/cwd')).toBe('/cwd');
    expect(defaultMcpRepo({ CLAUDE_PROJECT_DIR: '${CLAUDE_PROJECT_DIR}' }, '/cwd')).toBe('/cwd');
  });
});
