import { readFile, writeFile, mkdir, readdir, lstat, realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveInRepo, isKicadFile } from '../util/paths.js';

export async function toolReadFile(
  repoRoot: string,
  p: string,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  const abs = resolveInRepo(repoRoot, p);
  const text = await readFile(abs, 'utf8');
  if (startLine === undefined) return text;
  const lines = text.split(/\r\n|\r|\n/);
  const from = Math.max(1, startLine);
  const to = Math.min(lines.length, endLine ?? lines.length);
  return lines
    .slice(from - 1, to)
    .map((l, i) => `${from + i}: ${l}`)
    .join('\n');
}

/** New files only; refuses to overwrite anything and to create KiCad files (SPEC §4.2). */
export async function toolWriteFile(repoRoot: string, p: string, content: string): Promise<string> {
  const abs = resolveInRepo(repoRoot, p);
  if (isKicadFile(abs)) {
    throw new Error(`write_file refuses KiCad files (${p}); use edit_file with anchors instead`);
  }
  if (existsSync(abs)) {
    throw new Error(`write_file refuses to overwrite existing file ${p}; use edit_file`);
  }
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, 'utf8');
  return `wrote ${p}`;
}

/**
 * Exact-match anchored replace; fails with an actionable error unless unique.
 * `replaceAll` replaces every occurrence (the rename case, AC-3.1) while still
 * being a surgical text edit on the s-expression source.
 */
export async function toolEditFile(
  repoRoot: string,
  p: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): Promise<string> {
  if (oldString === '') throw new Error('edit_file: old_string must not be empty');

  const abs = resolveInRepo(repoRoot, p);
  const text = await readFile(abs, 'utf8');

  const l0 = oldString.split(/\r\n|\n|\r/);
  // A ranged read_file shows each CRLF line with its CR, so a copied line ends in a bare CR
  // that is the file's line break, not something the model meant to delete.
  if (oldString.endsWith('\r') && !/[\r\n]$/.test(newString)) newString += '\r';
  const l1 = newString.split(/\r\n|\n|\r/);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const runAnchorRegex = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`edit_file: anchor too long (${l0.length} lines) in ${p}; use a shorter unique excerpt`);
      }
      throw error;
    }
  };
  const normalizedRe = runAnchorRegex(() => new RegExp(l0.map(esc).join('(?:\\r\\n|\\r(?!\\n)|\\n)'), 'g'));
  const re = normalizedRe;
  let lastBreak: string | undefined;
  let nextBreakAt = -1;
  let nextBreakValue: string | undefined;
  let noBreakFrom = Infinity;
  const breakAtOrAfter = (at: number) => {
    if (nextBreakValue !== undefined && at <= nextBreakAt) return nextBreakValue;
    if (at >= noBreakFrom) {
      return (lastBreak ??= text.match(/(\r\n|\n|\r)[^\r\n]*$/)?.[1] ?? '\n');
    }
    const nextBreak = text.slice(at).match(/\r\n|\r(?!\n)|\n/);
    if (nextBreak) {
      nextBreakAt = at + nextBreak.index!;
      nextBreakValue = nextBreak[0];
      return nextBreakValue;
    }
    noBreakFrom = at;
    return (lastBreak ??= text.match(/(\r\n|\n|\r)[^\r\n]*$/)?.[1] ?? '\n');
  };
  const replacementFor = (match: string, at: number) => {
    if (l1.length === 1) return newString;
    const localEol = l0.length === 1 ? breakAtOrAfter(at) : match.match(/\r\n|\r(?!\n)|\n/)![0];
    return l1.join(localEol);
  };

  if (replaceAll) {
    let count = 0;
    const out = runAnchorRegex(() => text.replace(normalizedRe, (match, at: number) => {
      count++;
      return replacementFor(match, at);
    }));
    if (count === 0) {
      throw new Error(`edit_file: anchor not found in ${p}; re-read the file and use an exact excerpt`);
    }
    await writeFile(abs, out, 'utf8');
    return `edited ${p} (${count} occurrence(s) replaced)`;
  }

  const matches = runAnchorRegex(() => [...text.matchAll(re)]);
  if (matches.length === 0) {
    throw new Error(`edit_file: anchor not found in ${p}; re-read the file and use an exact excerpt`);
  }
  if (matches.length > 1) {
    throw new Error(`edit_file: anchor matched ${matches.length} times in ${p}; widen the anchor with surrounding lines until it is unique, or pass replace_all: true to replace every occurrence`);
  }

  const match = matches[0]!;
  const first = match.index!;
  const replacement = replacementFor(match[0], first);
  await writeFile(abs, text.slice(0, first) + replacement + text.slice(first + match[0].length), 'utf8');
  return `edited ${p}`;
}

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.copperhead']);

/**
 * Longest match line returned to the model, in characters.
 *
 * The file-size bound in `toolSearch` (5 MB) bounds the file, not the line, and
 * on a one-object-per-line document those are very different limits. A
 * `transcript.jsonl` line is an entire `{ts, type, data}` record with tool
 * output inline, so a few matches inside one file can be hundreds of thousands
 * of tokens. A live run died on exactly that — `Prompt is too long · the
 * request is ~1003121 tokens (limit 1000000) but this conversation is only
 * ~403383 tokens`, the balance being search results — and it cost a stage
 * attempt. The agent had done nothing wrong: it searched the repo it was told
 * to work in, and a `run-logs/` directory happened to be sitting in it.
 *
 * A match is a pointer, not a payload — enough to see the hit and decide
 * whether to read the file. Truncation is marked so a clipped line is
 * distinguishable from a short one.
 */
const MAX_MATCH_CHARS = 400;

/** Clip one match line to `MAX_MATCH_CHARS`, marking it when clipped. */
function clipMatch(line: string): string {
  const t = line.trim();
  return t.length <= MAX_MATCH_CHARS ? t : `${t.slice(0, MAX_MATCH_CHARS)}… [+${t.length - MAX_MATCH_CHARS} chars]`;
}

export function globToRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?'; // zero or more directories
      i += 2;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 1;
    } else if (glob[i] === '*') {
      out += '[^/]*';
    } else if (glob[i] === '?') {
      out += '.';
    } else {
      out += glob[i]!.replace(/[.+^${}()|[\]\\]/, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}


/** ripgrep-style regex search implemented natively (no rg dependency). */
export async function toolSearch(
  repoRoot: string,
  pattern: string,
  glob?: string,
  maxMatches = 200,
): Promise<SearchMatch[]> {
  const re = new RegExp(pattern);
  const globRe = glob ? globToRegex(glob) : null;
  const matches: SearchMatch[] = [];
  // The walk follows symlinks (stat does), so it needs the same containment rule
  // the other file tools get from resolveInRepo, plus loop protection: a link
  // pointing at an ancestor is otherwise descended until the OS throws ELOOP,
  // which takes down search for the whole run.
  const realRoot = await realpath(repoRoot).catch(() => path.resolve(repoRoot));
  // Loop protection is scoped to the *current path*, not the whole walk. A cycle
  // always means revisiting an ancestor, so an ancestor set terminates the walk
  // while still visiting siblings: a global set would also drop non-cyclic
  // aliases, hiding a real directory behind an in-repo symlink pointing at it.
  const ancestors = new Set<string>([realRoot]);

  /** The real path of `abs`, or null when it resolves outside the repo. */
  async function insideRoot(abs: string): Promise<string | null> {
    const real = await realpath(abs).catch(() => null);
    if (real === null) return null;
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    return real;
  }

  async function walk(dir: string): Promise<void> {
    if (matches.length >= maxMatches) return;
    for (const entry of await readdir(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const abs = path.join(dir, entry);
      const rel = path.relative(repoRoot, abs);
      // lstat describes the entry itself; stat would describe the link target
      // and hide that this is a link at all.
      const link = await lstat(abs).catch(() => null);
      if (link === null) continue; // vanished mid-walk
      // Resolved once and reused below: containment and loop detection are the
      // same question about the same entry, and realpath is a syscall.
      const real = link.isSymbolicLink() ? await insideRoot(abs) : null;
      if (link.isSymbolicLink() && real === null) continue; // escapes the repo

      const st = await stat(abs).catch(() => null);
      if (st === null) continue; // broken link or race
      if (st.isDirectory()) {
        const realDir = real ?? (await insideRoot(abs));
        if (realDir === null) continue;
        if (ancestors.has(realDir)) continue; // on the current path already: a loop
        ancestors.add(realDir);
        await walk(abs);
        ancestors.delete(realDir);
      } else if (st.size < 5_000_000 && (!globRe || globRe.test(rel))) {
        let text: string;
        try {
          text = await readFile(abs, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\u0000')) continue; // binary
        const lines = text.split(/\r\n|\r|\n/);
        for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
          if (re.test(lines[i]!)) matches.push({ file: rel, line: i + 1, text: clipMatch(lines[i]!) });
        }
      }
      if (matches.length >= maxMatches) return;
    }
  }
  await walk(repoRoot);
  return matches;
}
