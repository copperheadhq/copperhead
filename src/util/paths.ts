import path from 'node:path';
import os from 'node:os';
import { lstatSync, readlinkSync } from 'node:fs';

export class SandboxError extends Error {
  constructor(
    public readonly attempted: string,
    why?: 'link' | 'unchecked',
  ) {
    super(
      why === 'unchecked'
        ? `path cannot be checked against the repo root (a loop of symbolic links, a path that is too long, or a folder that cannot be read): ${attempted}`
        : `path escapes repo root${why === 'link' ? ' through a symbolic link' : ''}: ${attempted}`,
    );
    this.name = 'SandboxError';
  }
}

/** The most symbolic links one path may pass through. Linux follows 40, then fails with ELOOP. */
const MAX_LINK_HOPS = 40;

/** The most pieces one walk looks at, pieces of the path and of link targets together. A real path has a few dozen. */
const MAX_STEPS = 4096;

/** No system takes a longer path in one call (Linux 4,096 bytes, Windows 32,767 characters), so a longer one is not walked at all. */
const MAX_PATH_CHARS = 32768;

/**
 * A POSIX file system names things in bytes, and a link name or target may hold bytes that are not
 * valid UTF-8, which a JavaScript string cannot. So on POSIX a path is walked as a string with one
 * character per byte, and turned back into bytes for every call to the file system.
 */
const BYTES = path.sep === '/';
const asBytes = (p: string): string => (BYTES ? Buffer.from(p, 'utf8').toString('latin1') : p);
const toFs = (p: string): string | Buffer => (BYTES ? Buffer.from(p, 'latin1') : p);

/** The pieces of a path or of a link's target, without empty ones. */
function pieces(p: string): string[] {
  return p.split(path.sep === '\\' ? /[\\/]+/ : /\/+/).filter((x) => x !== '');
}

/**
 * `abs` with every symbolic link followed the way the operating system follows it, or `null` when
 * the path cannot be checked: it passes through more than MAX_LINK_HOPS links, it has more than
 * MAX_STEPS pieces, a link cannot be read, or looking at a piece fails for any reason but "it does
 * not exist" (for example the path has grown longer than the system accepts in one call, while the
 * system itself reaches the same place through links in shorter steps). The caller then refuses.
 *
 * The path is walked one piece at a time from its root. A `..` goes up from the folder reached so
 * far, not from where a link sits: `sub/../x` with `sub -> ../outside` is a file beside the repo,
 * not a file in it. `path.resolve` and the JavaScript `fs.realpathSync` both remove such a `..` as
 * text before they follow any link, and `fs.realpathSync.native` needs every piece to exist, so none
 * of them can decide this. A piece that does not exist is kept as written, so the path of a file
 * that is about to be created can still be checked. `abs` is in the byte form of `asBytes`.
 */
function followLinks(abs: string): string | null {
  const { root } = path.parse(abs);
  let out = root;
  const todo = pieces(abs.slice(root.length)).reverse(); // the next piece is the last one, so taking it costs nothing
  let hops = 0;
  let steps = 0;
  while (todo.length > 0) {
    if (++steps > MAX_STEPS) return null;
    const piece = todo.pop()!;
    if (piece === '.') continue;
    if (piece === '..') {
      out = path.dirname(out);
      continue;
    }
    const next = path.join(out, piece);
    let isLink: boolean;
    try {
      isLink = lstatSync(toFs(next)).isSymbolicLink();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null; // cannot tell what is there: refuse
      out = next; // does not exist (yet): nothing to follow
      continue;
    }
    if (!isLink) {
      out = next;
      continue;
    }
    if (++hops > MAX_LINK_HOPS) return null;
    let target: string;
    try {
      target = readlinkSync(toFs(next), BYTES ? 'latin1' : undefined);
    } catch {
      return null;
    }
    if (path.isAbsolute(target)) {
      out = path.parse(target).root;
      todo.push(...pieces(target.slice(out.length)).reverse());
    } else {
      todo.push(...pieces(target).reverse()); // relative to the folder that holds the link, which is `out`
    }
  }
  return out;
}

/**
 * Resolve a repo-relative path and reject anything that escapes the repo root
 * (AC-4.2), also through a symbolic link. All file tools must go through this.
 * Returns the path as written (links are checked, not replaced).
 */
export function resolveInRepo(repoRoot: string, p: string): string {
  const abs = path.resolve(repoRoot, p);
  const root = path.resolve(repoRoot);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new SandboxError(p);
  }
  if (abs.length > MAX_PATH_CHARS) throw new SandboxError(p, 'unchecked');
  // The text says the path is inside. A link on the way can still lead out, or lead into a loop.
  const realRoot = followLinks(asBytes(root));
  const realAbs = followLinks(asBytes(abs));
  if (realRoot === null || realAbs === null) throw new SandboxError(p, 'unchecked');
  if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) throw new SandboxError(p, 'link');
  return abs;
}

export function isKicadFile(p: string): boolean {
  return /\.(kicad_sch|kicad_pcb|kicad_pro|kicad_sym|kicad_mod)$/.test(p);
}

/** Shorten absolute paths for TTY chrome: `$HOME/…` → `~/…`. */
export function shortPath(p: string): string {
  const home = os.homedir();
  if (home && (p === home || p.startsWith(home + path.sep))) {
    return '~' + p.slice(home.length);
  }
  return p;
}
