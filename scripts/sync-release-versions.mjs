#!/usr/bin/env node
/**
 * Carry package.json's version into every distribution file
 * (stabilize-mcp-distribution D9). Runs as the `version` lifecycle script, so
 * `npm version <next>` rewrites these beside package.json and stages them; a
 * test (test/distribution.test.ts) fails if any of them disagrees.
 *
 *   plugins/copperhead/.claude-plugin/plugin.json   version
 *   plugins/copperhead/.mcp.json                    the npx pin copperhead@<version>
 *   server.json                                     version, and the npm package's version
 *
 * The marketplace entry deliberately carries no version: plugin.json is the
 * only plugin version, and a second one would draw a validate warning.
 *
 * Usage: node scripts/sync-release-versions.mjs [--check] [--stage]
 *   --check  write nothing; exit 1 and name each file that disagrees
 *   --stage  `git add` the rewritten files (what the lifecycle script passes)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = 'copperhead';

/** Each distribution file, and how to set the version in its parsed JSON. */
export const TARGETS = [
  {
    file: 'plugins/copperhead/.claude-plugin/plugin.json',
    apply: (json, version) => {
      json.version = version;
    },
  },
  {
    file: 'plugins/copperhead/.mcp.json',
    apply: (json, version) => {
      const args = json.mcpServers?.copperhead?.args;
      const i = Array.isArray(args) ? args.findIndex((a) => typeof a === 'string' && a.startsWith(`${PACKAGE}@`)) : -1;
      if (i < 0) throw new Error(`plugins/copperhead/.mcp.json: no ${PACKAGE}@<version> argument to pin`);
      args[i] = `${PACKAGE}@${version}`;
    },
  },
  {
    file: 'server.json',
    apply: (json, version) => {
      json.version = version;
      const pkg = (json.packages ?? []).find((p) => p.registryType === 'npm' && p.identifier === PACKAGE);
      if (!pkg) throw new Error(`server.json: no npm package entry for ${PACKAGE}`);
      pkg.version = version;
    },
  },
];

const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
const serialize = (json) => `${JSON.stringify(json, null, 2)}\n`;

export function syncVersions({ check = false } = {}) {
  const { version } = JSON.parse(read('package.json'));
  const stale = [];
  for (const { file, apply } of TARGETS) {
    const before = read(file);
    const json = JSON.parse(before);
    apply(json, version);
    const after = serialize(json);
    if (after === before) continue;
    stale.push(file);
    if (!check) writeFileSync(path.join(ROOT, file), after, 'utf8');
  }
  return { version, stale };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const check = process.argv.includes('--check');
  const { version, stale } = syncVersions({ check });
  if (check) {
    if (stale.length) {
      console.error(`distribution files disagree with package.json ${version}: ${stale.join(', ')}`);
      console.error('run: node scripts/sync-release-versions.mjs');
      process.exit(1);
    }
    console.log(`every distribution file names ${version}`);
  } else {
    for (const f of stale) console.log(`${f} -> ${version}`);
    if (process.argv.includes('--stage') && stale.length) {
      execFileSync('git', ['add', '--', ...stale], { cwd: ROOT, stdio: 'inherit' });
    }
  }
}
