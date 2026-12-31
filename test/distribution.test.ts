import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import Ajv from 'ajv';
// @ts-expect-error -- a plain .mjs script; its exports are exercised here, not typed.
import { syncVersions, TARGETS } from '../scripts/sync-release-versions.mjs';

/**
 * claude-distribution (stabilize-mcp-distribution): the Claude Code plugin, its
 * marketplace, the MCP Registry entry, one version across all of them, and the
 * privacy facts code can check. The plugin rules mirror the directory's
 * automated pre-submission checks that a repo controls; `claude plugin
 * validate` covers the schema itself where the CLI is installed.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'copperhead');
const json = <T = Record<string, unknown>>(rel: string): T => JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8')) as T;

interface PluginManifest {
  name: string;
  version: string;
  description: string;
  author: { name: string };
  license: string;
  privacyPolicyUrl: string;
  documentationUrl: string;
  supportUrl: string;
  icon: string;
  userConfig: Record<string, { type: string; title: string; description: string; required?: boolean; sensitive?: boolean }>;
}
interface McpConfig {
  mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
}

const pkg = json<{ version: string; mcpName: string; name: string; scripts: Record<string, string> }>('package.json');
const manifest = json<PluginManifest>('plugins/copperhead/.claude-plugin/plugin.json');
const mcp = json<McpConfig>('plugins/copperhead/.mcp.json');
const server = mcp.mcpServers.copperhead!;

/** Every entry under the plugin folder, relative to it. */
function walk(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    const rel = path.relative(base, full);
    return lstatSync(full).isDirectory() && !lstatSync(full).isSymbolicLink() ? [rel, ...walk(full, base)] : [rel];
  });
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const KEY_SHAPED = /\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,})\b/;

describe('the Claude Code plugin', () => {
  it('has a directory-valid name and the listing fields set', () => {
    expect(manifest.name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
    expect(manifest.name).not.toMatch(/^(claude|anthropic|official|plugin|mcp|test)$/);
    expect(manifest.version).toBeTruthy();
    expect(manifest.description).toBeTruthy();
    expect(manifest.author?.name).toBeTruthy();
    expect(manifest.license).toBe('Apache-2.0');
    for (const field of ['documentationUrl', 'supportUrl', 'privacyPolicyUrl'] as const) {
      expect(manifest[field], field).toMatch(/^https:\/\//);
    }
    expect(existsSync(path.join(PLUGIN, manifest.icon)), 'icon must be inside the plugin').toBe(true);
  });

  it('holds only regular text files under 256 KiB (images aside), with no symlinks or OS junk', () => {
    const problems: string[] = [];
    const entries = walk(PLUGIN);
    expect(entries.length).toBeLessThanOrEqual(512);
    for (const rel of entries) {
      const full = path.join(PLUGIN, rel);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) problems.push(`${rel}: symlink`);
      if (/(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|__MACOSX)$/.test(rel)) problems.push(`${rel}: OS file`);
      if (!st.isFile()) continue;
      if (IMAGE.test(rel)) continue;
      if (st.size >= 256 * 1024) problems.push(`${rel}: ${st.size} bytes`);
      const buf = readFileSync(full);
      if (buf.includes(0)) problems.push(`${rel}: binary`);
      if (KEY_SHAPED.test(buf.toString('utf8'))) problems.push(`${rel}: holds a credential-shaped value`);
    }
    expect(problems).toEqual([]);
  });

  it('runs the exact published version through npx, naming no variable in its command (spec: pinned package)', () => {
    expect(Object.keys(mcp.mcpServers)).toEqual(['copperhead']);
    expect(server.command).toBe('npx');
    expect(server.args).toEqual(['-y', `copperhead@${pkg.version}`, 'mcp']);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const part of [server.command, ...server.args]) expect(part).not.toContain('${');
    // The directory blocks these in a server's env; none belongs here anyway.
    for (const name of Object.keys(server.env ?? {})) {
      expect(name).not.toMatch(/^(PATH|NODE_|NPM_CONFIG_|BUN_|UV_|PYTHON)/);
    }
    expect(existsSync(path.join(PLUGIN, '.npmrc'))).toBe(false);
  });

  it('prompts for model and keys as optional options, keys sensitive, passed only as COPPERHEAD_HOST_* (spec: configuration prompts)', () => {
    const cfg = manifest.userConfig;
    expect(Object.keys(cfg).sort()).toEqual(['anthropic_api_key', 'model', 'openai_api_key']);
    for (const [key, opt] of Object.entries(cfg)) {
      expect(opt.required, key).not.toBe(true);
      expect(opt.title && opt.description, key).toBeTruthy();
    }
    expect(cfg.anthropic_api_key!.sensitive).toBe(true);
    expect(cfg.openai_api_key!.sensitive).toBe(true);
    expect(server.env).toEqual({
      COPPERHEAD_HOST_MODEL: '${user_config.model}',
      COPPERHEAD_HOST_ANTHROPIC_API_KEY: '${user_config.anthropic_api_key}',
      COPPERHEAD_HOST_OPENAI_API_KEY: '${user_config.openai_api_key}',
    });
    // Every key-bearing env value refers to a sensitive option.
    for (const [name, value] of Object.entries(server.env ?? {})) {
      if (!/_KEY$/.test(name)) continue;
      const opt = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(value)?.[1];
      expect(opt && cfg[opt]?.sensitive, `${name} must come from a sensitive option`).toBe(true);
    }
  });

  it('ships the companion skill with parseable front matter', () => {
    const skill = readFileSync(path.join(PLUGIN, 'skills', 'copperhead', 'SKILL.md'), 'utf8');
    const front = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
    expect(front).toMatch(/^name: copperhead$/m);
    expect(front).toMatch(/^description: \S.+$/m);
    expect(skill).toContain('copperhead_sync_resolve');
    expect(skill).not.toMatch(/experimental/i);
  });

  it('discloses what it runs, fetches and sends, with three example prompts and the privacy link (spec: README discloses)', () => {
    const readme = readFileSync(path.join(PLUGIN, 'README.md'), 'utf8');
    const prose = readme.replace(/```[\s\S]*?```/g, ' ');
    expect(prose.split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).length).toBeGreaterThanOrEqual(40);
    for (const needle of ['npx', 'kicad-cli', 'git', 'openspec', 'registry.npmjs.org', 'api.anthropic.com', 'api.openai.com', 'no telemetry', manifest.privacyPolicyUrl]) {
      expect(readme, needle).toContain(needle);
    }
    const examples = readme.split('## Example prompts')[1]?.split('\n## ')[0] ?? '';
    expect(examples.split('\n').filter((l) => l.startsWith('- ')).length).toBeGreaterThanOrEqual(3);
  });
});

describe('the self-hosted marketplace', () => {
  it('lists the plugin from its folder under an unreserved name, with no second version', () => {
    const market = json<{ name: string; owner: { name: string }; plugins: { name: string; source: string; version?: string }[] }>(
      '.claude-plugin/marketplace.json',
    );
    expect(market.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(market.name).not.toMatch(/^(claude-|anthropic-)|^claude-plugins-official$/);
    expect(market.owner.name).toBeTruthy();
    const entry = market.plugins.find((p) => p.name === 'copperhead');
    expect(entry?.source).toBe('./plugins/copperhead');
    expect(entry && 'version' in entry, 'plugin.json is the only plugin version').toBe(false);
    expect(existsSync(path.join(ROOT, entry!.source, '.claude-plugin', 'plugin.json'))).toBe(true);
  });
});

describe('the MCP Registry entry', () => {
  const entry = json<{
    name: string;
    description: string;
    version: string;
    packages: { registryType: string; identifier: string; version: string; transport: { type: string }; packageArguments: { type: string; value?: string }[] }[];
  }>('server.json');

  it('validates against the pinned registry schema (spec: entry validates)', () => {
    const schema = json('test/fixtures/mcp-registry/server.schema.json');
    const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
    const validate = ajv.compile(schema);
    expect(validate(entry), JSON.stringify(validate.errors, null, 2)).toBe(true);
    expect(entry.description.length).toBeLessThanOrEqual(100);
  });

  it('claims the npm package by mcpName and runs it as `copperhead mcp` over stdio (spec: ownership fields agree)', () => {
    expect(entry.name).toBe('io.github.copperheadhq/copperhead');
    expect(pkg.mcpName).toBe(entry.name);
    const npm = entry.packages.find((p) => p.registryType === 'npm');
    expect(npm?.identifier).toBe(pkg.name);
    expect(npm?.transport).toEqual({ type: 'stdio' });
    expect(npm?.packageArguments[0]).toEqual({ type: 'positional', value: 'mcp' });
  });
});

describe('one version across distribution files', () => {
  it('every distribution file names package.json\'s version (spec: drift fails the suite)', () => {
    const found: Record<string, string> = {
      'plugins/copperhead/.claude-plugin/plugin.json': manifest.version,
      'plugins/copperhead/.mcp.json npx pin': server.args[1]!.replace(/^copperhead@/, ''),
      'server.json version': json<{ version: string }>('server.json').version,
      'server.json npm package': json<{ packages: { version: string }[] }>('server.json').packages[0]!.version,
    };
    const disagree = Object.entries(found)
      .filter(([, v]) => v !== pkg.version)
      .map(([f, v]) => `${f} names ${v}, package.json ${pkg.version}`);
    expect(disagree).toEqual([]);
    expect(syncVersions({ check: true }).stale).toEqual([]);
  });

  it('runs the sync from npm version, so a bump carries every file', () => {
    expect(pkg.scripts.version).toBe('node scripts/sync-release-versions.mjs --stage');
    expect((TARGETS as { file: string }[]).map((t) => t.file).sort()).toEqual(
      ['plugins/copperhead/.claude-plugin/plugin.json', 'plugins/copperhead/.mcp.json', 'server.json'].sort(),
    );
  });
});

describe('privacy facts the code can check', () => {
  // The policy says copperhead has no telemetry and only reaches the model
  // provider the user chose, apart from the keyed Anthropic/OpenAI rate-limit
  // failover it discloses. Network clients may live only where providers are
  // built; adding one anywhere else fails here, and the policy must change with it.
  const ALLOWED = new Set([
    'src/agent/providers/anthropic.ts',
    'src/agent/providers/openai.ts',
    'src/agent/providers/claude-code.ts',
    'src/agent/providers/codex.ts',
    'src/agent/loop.ts', // builds the Codex provider via a lazy SDK import
  ]);
  const NETWORK = /\bfetch\(|from ['"](?:node:)?(?:https?|net|dgram|undici)['"]|require\(['"](?:node:)?https?['"]\)|new (?:OpenAI|Anthropic)\(|@openai\/codex-sdk|claude-agent-sdk|\bWebSocket\b/;

  it('opens network connections only from provider modules', () => {
    const offenders: string[] = [];
    const scan = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (lstatSync(full).isDirectory()) scan(full);
        else if (/\.ts$/.test(name)) {
          const rel = path.relative(ROOT, full).split(path.sep).join('/');
          if (NETWORK.test(readFileSync(full, 'utf8')) && !ALLOWED.has(rel)) offenders.push(rel);
        }
      }
    };
    scan(path.join(ROOT, 'src'));
    expect(offenders).toEqual([]);
  });

  it('discloses the Anthropic/OpenAI rate-limit failover wherever the data flow is described', () => {
    // loop.ts otherProvider(): a rate-limited keyed run resends its conversation to
    // the other keyed provider when that key is also set. If this stops being true,
    // the three texts below must change with it.
    const loop = readFileSync(path.join(ROOT, 'src', 'agent', 'loop.ts'), 'utf8');
    expect(loop).toMatch(/function otherProvider\(/);
    for (const rel of [
      'docs/src/content/docs/privacy.md',
      'docs/src/content/docs/reference/mcp.md',
      'plugins/copperhead/README.md',
    ]) {
      expect(readFileSync(path.join(ROOT, rel), 'utf8'), rel).toMatch(/fails over/);
    }
  });

  it('publishes the policy page the plugin links', () => {
    expect(manifest.privacyPolicyUrl).toBe('https://docs.copperhead.sh/privacy/');
    const page = path.join(ROOT, 'docs', 'src', 'content', 'docs', 'privacy.md');
    expect(existsSync(page)).toBe(true);
    const text = readFileSync(page, 'utf8');
    for (const heading of ['What copperhead collects', 'What leaves your machine', 'What is stored', 'Sharing', 'Contact']) {
      expect(text, heading).toContain(heading);
    }
  });
});
