import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Newest local-history entries to keep when capping `.history/` (see
 *  pruneHistoryDir). Enough to preserve a useful recovery window, bounded enough
 *  that the dir cannot grow without limit across a long run. */
export const DEFAULT_HISTORY_KEEP = 200;

/**
 * Cap the growth of a repo's `.history/` directory (4.1). KiCad (and editor
 * local-history) rewrite a snapshot on every project touch, so across a long
 * run `.history/` grows without bound and was a contributor to the disk-fill
 * halt (I8). It is gitignored, so its contents are disposable: keep the newest
 * `keepNewest` files by mtime and remove the rest. Recursive (local history
 * mirrors the workspace tree), best-effort (every error is swallowed — pruning
 * housekeeping must never fail a run), and a no-op when the dir is absent or
 * already under the cap. Returns the number of files removed.
 */
export async function pruneHistoryDir(repoRoot: string, keepNewest = DEFAULT_HISTORY_KEEP): Promise<number> {
  const root = path.join(repoRoot, '.history');
  const files: Array<{ full: string; mtimeMs: number }> = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable dir — skip it
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        try {
          const st = await stat(full);
          files.push({ full, mtimeMs: st.mtimeMs });
        } catch {
          // stat race — skip this file
        }
      }
    }
  };
  await walk(root);
  if (files.length <= keepNewest) return 0;
  files.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first
  let removed = 0;
  for (const f of files.slice(keepNewest)) {
    try {
      await rm(f.full, { force: true });
      removed++;
    } catch {
      // permission/race — leave it, keep pruning the rest
    }
  }
  return removed;
}

/**
 * Every scratch dir copperhead makes under the OS temp dir shares this prefix:
 * kicad-cli ERC/DRC (`copperhead-`), the KiCad edit probe (`copperhead-validate-`),
 * the failed-run backup (`copperhead-runs-`), the provider working dirs
 * (`copperhead-cc-`, `copperhead-codex-`, `copperhead-cursor-`) and the rest.
 * Each site removes its own dir in a `finally`, but a watchdog SIGKILL of the
 * process tree or a hard abort skips that cleanup, so stale dirs accumulate across
 * runs and can eventually fill the disk (I8). The startup sweep reclaims them.
 *
 * The prefix only finds candidates. Anything can be named `copperhead-*` (a
 * user's project, a git worktree, a test fixture), so a name is no licence to
 * delete a dir recursively (#359): the sweep also needs the ownership marker
 * below, which only createCopperheadTempDir writes.
 */
export const TEMP_PREFIX = 'copperhead-';

/**
 * The ownership marker: a file createCopperheadTempDir writes into every scratch
 * dir it makes, and that the sweep must find, byte for byte, before it deletes a
 * dir. Its name and text are an on-disk format: the sweep of a later version has
 * to read what this one wrote, so change them only together with a way to still
 * read the old stamp.
 */
export const TEMP_OWNERSHIP_MARKER_NAME = '.copperhead-owned-temp';
export const TEMP_OWNERSHIP_MARKER_CONTENT = 'copperhead-owned-temp\nv1\n';

/**
 * Make a scratch dir `copperhead-<label>XXXXXX` under `root` (the OS temp dir by
 * default) and stamp it with the ownership marker. Every site that needs one
 * calls this instead of mkdtemp (test/tmp-sweep.test.ts fails on any other
 * mkdtemp call under src/), so the sweep can tell these dirs from anything else
 * that starts with `copperhead-`. It returns the path, as mkdtemp does, and the
 * caller removes the dir as it did before. If the stamp cannot be written the
 * dir is removed again (best effort) and the error is thrown, so no unstamped
 * `copperhead-*` dir is left behind.
 */
export async function createCopperheadTempDir(label = '', root = tmpdir()): Promise<string> {
  const dir = await mkdtemp(path.join(root, `${TEMP_PREFIX}${label}`));
  try {
    // 'wx': never write through something that is already at the marker path
    await writeFile(path.join(dir, TEMP_OWNERSHIP_MARKER_NAME), TEMP_OWNERSHIP_MARKER_CONTENT, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return dir;
}

/** Default staleness cutoff for the startup sweep: 2h. Safe even for multi-hour
 * runs (10-min turns × per-stage retries × 8 stages): a live run's only
 * long-lived scratch dir is the provider's reused cwd, which is `utimes`-touched
 * every turn (ClaudeCodeProvider.ensureCwd), so its mtime never goes stale while
 * the process is alive; per-call kicad-cli dirs are removed within a turn. A dir
 * older than this therefore belongs to a dead run, and the window is short enough
 * that such a leak is reclaimed on the very next invocation. */
export const DEFAULT_STALE_MS = 2 * 60 * 60 * 1000;

/**
 * Does `dir` carry the ownership marker: a regular file holding exactly
 * TEMP_OWNERSHIP_MARKER_CONTENT? Any doubt (missing, a link, a directory, a FIFO,
 * other bytes, a read error) answers no, and no keeps the dir.
 */
async function carriesOwnershipMarker(dir: string): Promise<boolean> {
  const markerPath = path.join(dir, TEMP_OWNERSHIP_MARKER_NAME);
  try {
    // A link or a special file is refused here without being opened: a FIFO would
    // block the open for good (and `create` with it), a link would be read through.
    if (!(await lstat(markerPath)).isFile()) return false;
    // Then open once and judge the handle, not the path, so what is read is what was
    // checked even if the entry is swapped after the lstat above. O_NOFOLLOW refuses a
    // link and O_NONBLOCK keeps a FIFO from blocking the open; Windows has neither.
    const fh = await open(markerPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await fh.stat()).isFile()) return false;
      const expected = Buffer.from(TEMP_OWNERSHIP_MARKER_CONTENT, 'utf8');
      const buf = Buffer.alloc(expected.length + 1); // one spare byte: a longer file reads as longer
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return bytesRead === expected.length && buf.subarray(0, bytesRead).equals(expected);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/**
 * Remove leaked `copperhead-*` scratch dirs left in the OS temp dir by earlier
 * runs whose `finally` cleanup was skipped (watchdog kill / hard abort). A dir
 * is removed only when all three hold:
 *  - it is a real directory: a symlink (or a Windows junction) named `copperhead-*`
 *    is never entered, followed or removed;
 *  - its mtime is older than `maxAgeMs`, so a concurrent run's fresh scratch dirs
 *    are never touched;
 *  - it carries the ownership marker that createCopperheadTempDir stamps, so a
 *    project, worktree or fixture that merely starts with `copperhead-` is never
 *    touched (#359).
 * Dirs left by versions before the marker existed carry none and are kept: nothing
 * tells them from a user's folder, so delete those by hand.
 *
 * The removal deletes the marker last, so a removal that stops halfway leaves a dir that a
 * later sweep still recognises.
 *
 * Between the marker check and the removal there is a short window; the file API
 * has no single step that does both. A dir replaced by another one inside it would
 * be removed in the other's place. A link put there is removed as a link and its
 * target is left alone, since rm does not follow links.
 *
 * Best-effort: every error is swallowed (a temp dir we can't stat or remove is
 * not worth failing a run over), and the function returns the paths it removed
 * so a caller can log the reclaim.
 *
 * `now` is injected so the behaviour is deterministically testable; callers pass
 * `Date.now()`. `root` is the OS temp dir; tests pass a private directory, since
 * a sweep with a short cutoff over the shared temp dir deletes the scratch dirs
 * of every other process on the machine (a parallel test file's seeded KiCad
 * config among them).
 */
export async function sweepStaleTempDirs(now: number, maxAgeMs = DEFAULT_STALE_MS, root = tmpdir()): Promise<string[]> {
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return removed; // no temp dir / not readable — nothing to sweep
  }
  for (const name of entries) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const full = path.join(root, name);
    try {
      // lstat, not stat: it does not follow a link, so a symlink (or a Windows junction)
      // is not a directory here and is skipped
      const st = await lstat(full);
      if (!st.isDirectory()) continue;
      if (now - st.mtimeMs < maxAgeMs) continue; // too fresh: could be a live run
      if (!(await carriesOwnershipMarker(full))) continue; // not provably ours: keep it (#359)
      // The marker goes last: if this stops halfway (a file in use, a permission problem), the dir is
      // still marked and a later sweep finishes it. An rm of the whole dir may delete the marker first.
      for (const entry of await readdir(full)) {
        if (entry !== TEMP_OWNERSHIP_MARKER_NAME) await rm(path.join(full, entry), { recursive: true, force: true });
      }
      await rm(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      // stat/rm race or permission issue — skip this entry, keep sweeping.
    }
  }
  return removed;
}
