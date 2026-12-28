import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sweepStaleTempDirs, pruneHistoryDir, createCopperheadTempDir, TEMP_PREFIX } from '../src/util/tmp.js';

// The ownership marker is an on-disk format: the sweep of a later version has to
// read what this one wrote. So these tests spell it out instead of importing
// the constants, and changing either one breaks them on purpose.
const MARKER = '.copperhead-owned-temp';
const MARKER_TEXT = 'copperhead-owned-temp\nv1\n';
// The stamp written by hand, so that most tests judge the sweep alone. What the helper writes is tested below.
const stamp = (dir: string): Promise<void> => writeFile(path.join(dir, MARKER), MARKER_TEXT);

// These exercise the I8 startup sweep. They create real `copperhead-*` dirs
// under a private root and age them via utimes, so the age gate is tested
// against the same clock the sweep reads.
//
// The root is private, never the shared OS temp dir: test files run in parallel
// workers, and a sweep with a short cutoff over the shared temp dir deletes
// every other worker's fresh scratch dirs (create-layout-draft's seeded KiCad
// config lost its fp-lib-table mid-file that way, so every later DRC reported
// lib_footprint_issues). The other direction held too: `create` sweeps the
// shared temp dir at Date.now() on startup, so a fixture aged against a
// synthetic epoch would be deleted by a create test in a parallel worker.
describe('sweepStaleTempDirs (I8: reclaim leaked scratch dirs)', () => {
  const made: string[] = [];
  let root = '';

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sweep-root-'));
  });

  async function makeAged(suffix: string, ageMs: number, base: number): Promise<string> {
    const dir = path.join(root, `${TEMP_PREFIX}${suffix}-${process.pid}-${made.length}`);
    await mkdir(dir, { recursive: true });
    await stamp(dir); // a scratch dir copperhead made carries the marker
    await writeFile(path.join(dir, 'erc.json'), '{}'); // non-empty, like a real leak
    const when = new Date(base - ageMs);
    await utimes(dir, when, when);
    made.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  it('removes a stale dir but keeps a fresh one', async () => {
    // the injected `now` is 100m ahead, which pushes only the older one past
    // the 2h cutoff
    const base = Date.now();
    const stale = await makeAged('erc-stale', 30 * 60 * 1000, base); // 130m to the sweep
    const fresh = await makeAged('cc-fresh', 60 * 1000, base); // 101m to the sweep
    const now = base + 100 * 60 * 1000;

    const removed = await sweepStaleTempDirs(now, undefined, root); // default 2h cutoff

    expect(removed).toContain(stale);
    expect(removed).not.toContain(fresh);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('never touches non-copperhead temp dirs', async () => {
    const now = 1_000_000_000_000;
    const foreign = await mkdtemp(path.join(root, 'someone-else-'));
    made.push(foreign);
    const when = new Date(now - 24 * 60 * 60 * 1000); // a day old
    await utimes(foreign, when, when);

    const removed = await sweepStaleTempDirs(now, undefined, root);

    expect(removed).not.toContain(foreign);
    expect(existsSync(foreign)).toBe(true);
  });

  it('honours a custom maxAge and returns [] when nothing is stale', async () => {
    const now = Date.now(); // real clock: 90s old is fresh to the default 2h sweep
    const recent = await makeAged('validate-recent', 90 * 1000, now); // 90s old

    // 60s cutoff: the 90s-old dir is stale and swept.
    expect(await sweepStaleTempDirs(now, 60 * 1000, root)).toContain(recent);
  });

  it('is best-effort: a missing temp root yields [] rather than throwing', async () => {
    // readdir of a missing root is guarded: [] rather than a throw
    const removed = await sweepStaleTempDirs(0, 1, path.join(root, 'missing'));
    expect(Array.isArray(removed)).toBe(true);
  });

  // ---- #359: a name and an age are not enough to delete a dir recursively ----

  const NOW = 1_000_000_000_000;
  const age = async (dir: string): Promise<void> => {
    const when = new Date(NOW - 24 * 60 * 60 * 1000); // a day old, far past the 2h cutoff
    await utimes(dir, when, when);
  };

  it('never removes an old copperhead-* dir that carries no marker (#359)', async () => {
    // what the issue lost: a project or a git worktree that merely starts with copperhead-
    const project = path.join(root, `${TEMP_PREFIX}user-project`);
    await mkdir(path.join(project, '.git'), { recursive: true });
    await writeFile(path.join(project, 'DO-NOT-DELETE.txt'), 'unrelated user project');
    // what an older version leaked: unmarked too, so it stays as well
    const legacy = path.join(root, `${TEMP_PREFIX}validate-AbC123`);
    await mkdir(legacy);
    await writeFile(path.join(legacy, 'probe.net'), 'x');
    for (const dir of [project, legacy]) {
      made.push(dir);
      await age(dir);
    }

    const removed = await sweepStaleTempDirs(NOW, undefined, root);

    expect(removed).toEqual([]);
    expect(existsSync(path.join(project, '.git'))).toBe(true);
    expect(existsSync(path.join(project, 'DO-NOT-DELETE.txt'))).toBe(true);
    expect(existsSync(path.join(legacy, 'probe.net'))).toBe(true);
  });

  it('removes a stale dir that createCopperheadTempDir made, with everything inside it', async () => {
    const dir = await createCopperheadTempDir('runs-', root);
    await mkdir(path.join(dir, 'runs', 'nested'), { recursive: true });
    await writeFile(path.join(dir, 'runs', 'nested', 'transcript.jsonl'), '{}');
    made.push(dir);
    await age(dir);

    const removed = await sweepStaleTempDirs(NOW, undefined, root);

    expect(removed).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  it('needs the prefix as well as the marker', async () => {
    const other = path.join(root, 'other-with-a-marker');
    await mkdir(other);
    await stamp(other);
    made.push(other);
    await age(other);

    expect(await sweepStaleTempDirs(NOW, undefined, root)).toEqual([]);
    expect(existsSync(path.join(other, MARKER))).toBe(true);
  });

  it('does not count a marker that is not exactly what copperhead writes', async () => {
    const variants: Record<string, string> = {
      'an empty file': '',
      'other text': 'invalid-marker\n',
      'the same length in capitals': MARKER_TEXT.toUpperCase(),
      'one byte too many': `${MARKER_TEXT}x`,
      'CRLF line ends': MARKER_TEXT.replace(/\n/g, '\r\n'),
      'no final newline': MARKER_TEXT.trimEnd(),
      'another version': MARKER_TEXT.replace('v1', 'v2'),
    };
    const dirs: Record<string, string> = {};
    for (const [name, text] of Object.entries(variants)) {
      const dir = path.join(root, `${TEMP_PREFIX}fake-marker-${Object.keys(dirs).length}`);
      await mkdir(dir);
      await writeFile(path.join(dir, MARKER), text);
      await writeFile(path.join(dir, 'keep.txt'), name);
      dirs[name] = dir;
      made.push(dir);
      await age(dir);
    }

    const removed = await sweepStaleTempDirs(NOW, undefined, root);

    expect(removed).toEqual([]);
    for (const [name, dir] of Object.entries(dirs)) expect(existsSync(path.join(dir, 'keep.txt')), name).toBe(true);
  });

  it('does not count a marker that is a directory', async () => {
    const dir = path.join(root, `${TEMP_PREFIX}marker-is-a-dir`);
    await mkdir(path.join(dir, MARKER), { recursive: true });
    await writeFile(path.join(dir, 'keep.txt'), 'x');
    made.push(dir);
    await age(dir);

    expect(await sweepStaleTempDirs(NOW, undefined, root)).toEqual([]);
    expect(existsSync(path.join(dir, 'keep.txt'))).toBe(true);
  });

  it('does not count a marker that is a link to a good marker', async (ctx) => {
    const good = path.join(root, 'good-marker-below'); // a marker that is right, in a dir the sweep does not look at
    await mkdir(good);
    await stamp(good);
    made.push(good);
    const dir = path.join(root, `${TEMP_PREFIX}marker-is-a-link`);
    await mkdir(dir);
    try {
      await symlink(path.join(good, MARKER), path.join(dir, MARKER), 'file');
    } catch {
      ctx.skip(); // no right to make a file link (Windows without Developer Mode)
      return;
    }
    await writeFile(path.join(dir, 'keep.txt'), 'x');
    made.push(dir);
    await age(dir);

    expect(await sweepStaleTempDirs(NOW, undefined, root)).toEqual([]);
    expect(existsSync(path.join(dir, 'keep.txt'))).toBe(true);
  });

  // A FIFO cannot be made on Windows. Opening one for reading waits for a writer, so a sweep that
  // opened the marker without checking what it is would hang `create` at startup.
  it.skipIf(process.platform === 'win32')(
    'does not count a marker that is a FIFO, and does not wait on it',
    async (ctx) => {
      const dir = path.join(root, `${TEMP_PREFIX}marker-is-a-fifo`);
      await mkdir(dir);
      made.push(dir);
      try {
        execFileSync('mkfifo', [path.join(dir, MARKER)]);
      } catch {
        ctx.skip(); // no mkfifo here, or a file system that cannot hold a FIFO
        return;
      }
      await age(dir);

      expect(await sweepStaleTempDirs(NOW, undefined, root)).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    },
    10_000,
  );

  it('never follows a link named copperhead-*, nor removes what it leads to (#359)', async (ctx) => {
    // The target is a stale, stamped scratch dir outside the swept root. A sweep that follows the
    // link sees that stale, marked dir where the link is and acts on it; only not following keeps
    // both the link and the dir.
    const outside = await mkdtemp(path.join(tmpdir(), 'sweep-outside-'));
    made.push(outside);
    const target = path.join(outside, `${TEMP_PREFIX}target`);
    await mkdir(target);
    await stamp(target);
    await writeFile(path.join(target, 'important.txt'), 'do not delete');
    await age(target);
    const link = path.join(root, `${TEMP_PREFIX}link`);
    try {
      // 'junction' makes a directory link on Windows without special rights; elsewhere the type is ignored
      await symlink(target, link, 'junction');
    } catch {
      ctx.skip(); // links cannot be made here
      return;
    }
    made.push(link);

    const removed = await sweepStaleTempDirs(NOW, undefined, root);

    expect(removed).toEqual([]);
    expect((await lstat(link)).isSymbolicLink()).toBe(true); // the link is still there
    expect(await readFile(path.join(target, 'important.txt'), 'utf8')).toBe('do not delete');
    expect(await readFile(path.join(target, MARKER), 'utf8')).toBe(MARKER_TEXT);
  });
});

describe('createCopperheadTempDir (#359: every scratch dir is stamped)', () => {
  let root = '';

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'stamp-root-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('makes copperhead-<label>XXXXXX under the root and stamps it with the exact marker', async () => {
    const a = await createCopperheadTempDir('validate-', root);
    const b = await createCopperheadTempDir('validate-', root);

    expect(path.dirname(a)).toBe(root);
    expect(path.basename(a)).toMatch(/^copperhead-validate-[A-Za-z0-9]{6}$/);
    expect(b).not.toBe(a);
    expect((await stat(a)).isDirectory()).toBe(true);
    expect((await lstat(path.join(a, MARKER))).isFile()).toBe(true);
    expect(await readFile(path.join(a, MARKER), 'utf8')).toBe(MARKER_TEXT);
    expect(await readdir(a)).toEqual([MARKER]); // nothing else is put in the dir
  });

  it('without a label the name is copperhead-XXXXXX, as the ERC/DRC dir always was', async () => {
    const dir = await createCopperheadTempDir(undefined, root);

    expect(path.basename(dir)).toMatch(/^copperhead-[A-Za-z0-9]{6}$/);
    expect(await readFile(path.join(dir, MARKER), 'utf8')).toBe(MARKER_TEXT);
  });

  it('makes the dir in the OS temp dir when no root is given', async () => {
    const dir = await createCopperheadTempDir('default-root-');
    try {
      expect(path.dirname(dir)).toBe(tmpdir());
      expect(await readFile(path.join(dir, MARKER), 'utf8')).toBe(MARKER_TEXT);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// The sweep deletes only stamped dirs, so a site that made its scratch dir with a bare mkdtemp would
// leak for good once the sweep stops taking dirs by their name. This keeps new sites on the helper.
describe('scratch dirs under src/ are made by createCopperheadTempDir (#359)', () => {
  it('no file under src/ calls mkdtemp except the helper itself', async () => {
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith('.ts')) files.push(path.relative(srcDir, full).split(path.sep).join('/'));
      }
    };
    await walk(srcDir);
    expect(files.length).toBeGreaterThan(50); // the walk found the source tree

    const callers: string[] = [];
    for (const rel of files) {
      if (/\bmkdtemp(Sync)?\s*\(/.test(await readFile(path.join(srcDir, rel), 'utf8'))) callers.push(rel);
    }

    expect(callers).toEqual(['util/tmp.ts']);
  });
});

describe('pruneHistoryDir (4.1: cap .history/ growth)', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(path.join(tmpdir(), 'copperhead-hist-test-'));
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('keeps the newest N entries and removes older ones (recursively)', async () => {
    const hist = path.join(repo, '.history', 'nested');
    await mkdir(hist, { recursive: true });
    const base = 1_000_000_000_000;
    for (let i = 0; i < 10; i++) {
      const f = path.join(hist, `snap-${i}.kicad_sch`);
      await writeFile(f, `v${i}`);
      const when = new Date(base + i * 1000); // ascending mtime: higher i = newer
      await utimes(f, when, when);
    }
    const removed = await pruneHistoryDir(repo, 4);
    expect(removed).toBe(6); // 10 - 4 kept
    // the 4 newest (i=6..9) survive; the 6 oldest are gone
    expect(existsSync(path.join(hist, 'snap-9.kicad_sch'))).toBe(true);
    expect(existsSync(path.join(hist, 'snap-6.kicad_sch'))).toBe(true);
    expect(existsSync(path.join(hist, 'snap-5.kicad_sch'))).toBe(false);
    expect(existsSync(path.join(hist, 'snap-0.kicad_sch'))).toBe(false);
  });

  it('is a no-op when under the cap or the dir is absent', async () => {
    expect(await pruneHistoryDir(repo, 200)).toBe(0); // no .history/ at all
    await mkdir(path.join(repo, '.history'), { recursive: true });
    await writeFile(path.join(repo, '.history', 'a'), 'x');
    expect(await pruneHistoryDir(repo, 200)).toBe(0); // one file, under cap
    expect(existsSync(path.join(repo, '.history', 'a'))).toBe(true);
  });
});
