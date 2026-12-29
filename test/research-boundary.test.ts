/**
 * The network boundary is proven by reachability, not by directory
 * (add-part-verification D13, D25; safety-rails "Network code is unreachable
 * from offline paths").
 *
 * 1. Nothing outside src/research/net.ts calls `fetch` or imports a socket or
 *    DNS module. (LLM providers talk to their APIs through their SDKs; that
 *    traffic is the LLM call itself and is out of this rule's scope.)
 * 2. net.ts, src/research/sources/ and the web check's finder and checker are
 *    unreachable through static or dynamic imports from src/kicad/,
 *    src/memory/, the check and export commands and the offline parts commands.
 *    Those paths may import offline modules (the evidence store, the record,
 *    the mapping tables) as long as those reach neither.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Strip comments so a word in a doc comment is not an import or a call. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/** Relative specifiers a file imports: static, re-exported, and dynamic with a string literal. */
function relativeImports(file: string): string[] {
  const text = code(readFileSync(file, 'utf8'));
  const specs = new Set<string>();
  for (const re of [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    for (const m of text.matchAll(re)) if (m[1]!.startsWith('.')) specs.add(m[1]!);
  }
  return [...specs];
}

function resolveImport(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [base.replace(/\.js$/, '.ts'), base + '.ts', path.join(base, 'index.ts')]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}

/** Every file reachable from `roots`, with the import chain that first reached it. */
export function reachable(roots: string[]): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue: string[] = [];
  for (const r of roots) {
    seen.set(r, [r]);
    queue.push(r);
  }
  while (queue.length) {
    const f = queue.shift()!;
    for (const spec of relativeImports(f)) {
      const to = resolveImport(f, spec);
      if (to && !seen.has(to)) {
        seen.set(to, [...seen.get(f)!, to]);
        queue.push(to);
      }
    }
  }
  return seen;
}

const rel = (p: string) => path.relative(ROOT, p);

/** What the offline paths must never reach. Paths that do not exist yet are still banned. */
const BANNED = (f: string) => {
  const r = rel(f).split(path.sep).join('/');
  return (
    r === 'src/research/net.ts' ||
    r.startsWith('src/research/sources/') ||
    r === 'src/research/web/finder.ts' ||
    r.startsWith('src/research/web/finders/') ||
    r === 'src/research/web/checker.ts' ||
    r === 'src/research/verify.ts'
  );
};

/** The offline paths (safety-rails): src/kicad/, src/memory/, check, export, and every parts command but verify (import, render, check, accept). */
function offlineRoots(): string[] {
  const roots = [...walk(path.join(SRC, 'kicad')), ...walk(path.join(SRC, 'memory'))];
  for (const f of ['commands/check.ts', 'commands/export.ts', 'commands/parts.ts']) roots.push(path.join(SRC, f));
  return roots.filter((f) => existsSync(f));
}

describe('one egress module', () => {
  it('only src/research/net.ts calls fetch or imports a socket, HTTP or DNS module', () => {
    const offenders: string[] = [];
    const netRe = /\bfetch\s*\(|globalThis\.fetch|\bfrom\s+['"](node:)?(http|https|http2|net|tls|dns|dns\/promises|dgram)['"]|\bfrom\s+['"]undici['"]|\brequire\s*\(\s*['"](node:)?(http|https|net|tls|dns)['"]/;
    for (const f of walk(SRC)) {
      if (rel(f) === path.join('src', 'research', 'net.ts')) continue;
      if (netRe.test(code(readFileSync(f, 'utf8')))) offenders.push(rel(f));
    }
    expect(offenders).toEqual([]);
  });

  it('the checker does reach net.ts (the ban on it is not vacuous)', () => {
    expect([...reachable([path.join(SRC, 'research', 'web', 'checker.ts')]).keys()].some(BANNED)).toBe(true);
  });

  it('parts verify does reach the checker and the finder (it lives outside commands/parts.ts)', () => {
    const seen = [...reachable([path.join(SRC, 'research', 'verify.ts')]).keys()].map(rel).map((r) => r.split(path.sep).join('/'));
    expect(seen).toContain('src/research/web/checker.ts');
    expect(seen).toContain('src/research/web/finder.ts');
  });

  it('net.ts does call fetch (the scan is not vacuous)', () => {
    expect(/\bfetch\s*\(/.test(code(readFileSync(path.join(SRC, 'research', 'net.ts'), 'utf8')))).toBe(true);
  });
});

describe('network code is unreachable from the offline paths', () => {
  it('no offline root reaches net.ts, sources/, the finder or the checker', () => {
    const roots = offlineRoots();
    expect(roots.length).toBeGreaterThan(10);
    const hits = [...reachable(roots).entries()].filter(([f]) => BANNED(f)).map(([, chain]) => chain.map(rel).join(' -> '));
    expect(hits).toEqual([]);
  });

  it('the offline modules (evidence store, extractor, labels, proofs) reach no network code', () => {
    // these are what `parts verify --offline` and `check` will import to replay web evidence
    const roots = ['research/evidence.ts', 'util/version.ts', 'util/redact.ts', 'research/web/extract.ts', 'research/web/labels.ts', 'research/web/prove.ts', 'research/web/page.ts', 'research/record.ts', 'research/target.ts', 'research/policy.ts', 'research/clock.ts', 'research/gates.ts'].map((f) => path.join(SRC, f));
    const hits = [...reachable(roots).keys()].filter(BANNED).map(rel);
    expect(hits).toEqual([]);
  });

  it('the walker finds a banned module through static, re-export and dynamic imports (positive control)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ch-reach-'));
    try {
      mkdirSync(path.join(dir, 'a'));
      writeFileSync(path.join(dir, 'root.ts'), "import { x } from './a/mid.js';\n// import './never.js'\n");
      writeFileSync(path.join(dir, 'a', 'mid.ts'), "export { y } from './re.js';\n");
      writeFileSync(path.join(dir, 'a', 're.ts'), "export const y = () => import('../net.js');\n");
      writeFileSync(path.join(dir, 'net.ts'), 'export const z = 1;\n');
      writeFileSync(path.join(dir, 'never.ts'), 'export const n = 1;\n');
      const seen = reachable([path.join(dir, 'root.ts')]);
      expect(seen.has(path.join(dir, 'net.ts'))).toBe(true);
      expect(seen.get(path.join(dir, 'net.ts'))!.map((p) => path.relative(dir, p))).toEqual(['root.ts', path.join('a', 'mid.ts'), path.join('a', 're.ts'), 'net.ts']);
      expect(seen.has(path.join(dir, 'never.ts'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
