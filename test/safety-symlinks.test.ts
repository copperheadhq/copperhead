import { describe, it, expect, afterAll } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveInRepo, SandboxError } from '../src/util/paths.js';
import { toolEditFile, toolReadFile, toolSearch, toolWriteFile } from '../src/agent/filetools.js';
import { HANDLERS } from '../src/capabilities/handlers.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import { reopenDeferredAffects } from '../src/memory/constraints.js';

// A repo that holds links pointing out of it (AC-4.2). Where the system refuses to make a link
// (Windows without the privilege), these tests are skipped.
const bases: string[] = [];
afterAll(async () => {
  for (const b of bases) await rm(b, { recursive: true, force: true });
});

function canLink(): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), 'ch-canlink-'));
  try {
    symlinkSync(dir, path.join(dir, 'probe'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const linkable = canLink();

/** <base>/repo (docs/note.txt) beside <base>/outside (secret.txt). realpath keeps macOS /tmp honest. */
async function layout(): Promise<{ base: string; repo: string; outside: string }> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ch-links-')));
  bases.push(base);
  const repo = path.join(base, 'repo');
  const outside = path.join(base, 'outside');
  await mkdir(path.join(repo, 'docs'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(repo, 'docs', 'note.txt'), 'inside\n', 'utf8');
  await writeFile(path.join(outside, 'secret.txt'), 'TOPSECRET\n', 'utf8');
  return { base, repo, outside };
}

describe.skipIf(!linkable)('path sandbox follows symbolic links (AC-4.2)', () => {
  it('refuses to read, write or edit through a link to a folder outside the repo', async () => {
    const { repo, outside } = await layout();
    await symlink('../outside', path.join(repo, 'out')); // relative target
    await symlink(outside, path.join(repo, 'docs', 'abs')); // absolute target, one folder down
    for (const dir of ['out', 'docs/abs']) {
      expect(() => resolveInRepo(repo, `${dir}/secret.txt`)).toThrow(SandboxError);
      await expect(toolReadFile(repo, `${dir}/secret.txt`)).rejects.toThrow(/through a symbolic link/);
      await expect(toolWriteFile(repo, `${dir}/planted.txt`, 'x\n')).rejects.toThrow(SandboxError);
      await expect(toolEditFile(repo, `${dir}/secret.txt`, 'TOPSECRET', 'CHANGED')).rejects.toThrow(SandboxError);
    }
    expect(existsSync(path.join(outside, 'planted.txt'))).toBe(false);
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('TOPSECRET\n');
  });

  it('refuses a write through a link to a file outside the repo that does not exist yet', async () => {
    const { repo, outside } = await layout();
    await symlink('../outside/planted.txt', path.join(repo, 'link'));
    expect(() => resolveInRepo(repo, 'link')).toThrow(SandboxError);
    await expect(toolWriteFile(repo, 'link', 'ESCAPED\n')).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'planted.txt'))).toBe(false);
  });

  it('applies ".." in a link after the link before it, as the kernel does', async () => {
    const { base, repo, outside } = await layout();
    await symlink('../outside', path.join(repo, 'sub'));
    // As text "sub/.." cancels out, so both look like files inside the repo. The kernel goes into
    // outside/ first, so ".." lands in the folder above the repo.
    await symlink('sub/../planted.txt', path.join(repo, 'dangling'));
    await symlink('sub/../outside/secret.txt', path.join(repo, 'existing'));
    expect(() => resolveInRepo(repo, 'dangling')).toThrow(SandboxError);
    await expect(toolWriteFile(repo, 'dangling', 'ESCAPED\n')).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(base, 'planted.txt'))).toBe(false);
    expect(() => resolveInRepo(repo, 'existing')).toThrow(SandboxError);
    await expect(toolReadFile(repo, 'existing')).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'planted.txt'))).toBe(false);
  });

  it('follows 40 links in a row like the kernel, and refuses a longer chain or a loop', async () => {
    const { repo, outside } = await layout();
    const inside = path.join(repo, 'docs', 'future.txt');
    const chain = async (name: string, length: number, end: string) => {
      await symlink(end, path.join(repo, `${name}${length}`));
      for (let i = length - 1; i >= 1; i--) await symlink(path.join(repo, `${name}${i + 1}`), path.join(repo, `${name}${i}`));
    };
    await chain('ok', 40, inside); // the kernel follows 40 links
    await chain('long', 41, inside); // ends inside the repo, but the kernel gives up (ELOOP): so does the check
    await chain('mid', 35, path.join(outside, 'planted-mid.txt')); // a long chain the kernel still follows, out
    await chain('near', 3, inside);
    await symlink('loop-b', path.join(repo, 'loop-a'));
    await symlink('loop-a', path.join(repo, 'loop-b'));
    expect(resolveInRepo(repo, 'ok1')).toBe(path.join(repo, 'ok1'));
    expect(() => resolveInRepo(repo, 'long1')).toThrow(/cannot be checked/);
    expect(() => resolveInRepo(repo, 'loop-a')).toThrow(/cannot be checked/);
    expect(() => resolveInRepo(repo, 'mid1')).toThrow(/through a symbolic link/);
    await expect(toolWriteFile(repo, 'mid1', 'ESCAPED\n')).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'planted-mid.txt'))).toBe(false);
    await expect(toolWriteFile(repo, 'near1', 'inside\n')).resolves.toBe('wrote near1');
    expect(await readFile(inside, 'utf8')).toBe('inside\n');
  });

  it('refuses a path it cannot check, instead of counting the failed look as "does not exist"', async (ctx) => {
    const { repo } = await layout();
    // A file name may not be longer than 255 bytes: looking at it fails with ENAMETOOLONG, not ENOENT.
    // The same failure is what a path longer than the system takes in one call gives. The check
    // cannot tell where such a path leads, so it must say no.
    const tooLong = 'n'.repeat(300);
    let code: string | undefined;
    try {
      lstatSync(path.join(repo, tooLong));
    } catch (e) {
      code = (e as NodeJS.ErrnoException).code;
    }
    if (code === undefined || code === 'ENOENT') ctx.skip(); // this file system takes any name length
    expect(() => resolveInRepo(repo, tooLong)).toThrow(/cannot be checked/);
    expect(() => resolveInRepo(repo, `docs/${tooLong}/x.txt`)).toThrow(SandboxError);
  });

  it('refuses a real folder chain longer than one call takes, reached through a short link', async (ctx) => {
    if (process.platform !== 'linux') ctx.skip(); // the sizes are Linux limits (macOS takes 1,024 bytes, Windows 260)
    const { repo, outside } = await layout();
    // <repo>/d/d/.../d is 2,047 folders deep. As a link target that is 4,093 bytes, so the system reads
    // down it in one step from the short link `s`, but no path to its bottom fits in the 4,096 bytes one
    // call takes: a `lstat` of the whole chain fails, and a check that took that failure for "does not
    // exist" would let the path through. An absolute link `out` at the bottom points outside the repo.
    // A shell `cd` loop stops at that limit, so a child process builds the chain from inside it.
    const chain = Array(2047).fill('d').join('/');
    const inChild = (script: string) => execFileSync(process.execPath, ['-e', script, repo, outside], { stdio: 'pipe' });
    let built = true;
    try {
      inChild(`const fs = require('node:fs');
        process.chdir(process.argv[1]);
        for (let i = 0; i < 2047; i++) { fs.mkdirSync('d'); process.chdir('d'); }
        fs.symlinkSync(process.argv[2], 'out');`);
      await symlink(chain, path.join(repo, 's'));
    } catch {
      built = false;
    }
    try {
      const bySystem = built ? await readFile(path.join(repo, 's', 'out', 'secret.txt'), 'utf8').catch(() => null) : null;
      if (bySystem !== 'TOPSECRET\n') ctx.skip(); // this system does not build or follow such a chain: nothing to check
      expect(() => resolveInRepo(repo, 's/out/secret.txt')).toThrow(/cannot be checked/);
      await expect(toolReadFile(repo, 's/out/secret.txt')).rejects.toThrow(SandboxError);
      await expect(toolWriteFile(repo, 's/out/planted.txt', 'x\n')).rejects.toThrow(SandboxError);
      expect(existsSync(path.join(outside, 'planted.txt'))).toBe(false);
    } finally {
      try {
        // remove the chain from the bottom up: `rm -r` would need a path longer than one call takes
        inChild(`const fs = require('node:fs');
          process.chdir(process.argv[1]);
          let depth = 0;
          for (;;) { try { process.chdir('d'); depth++; } catch { break; } }
          try { fs.unlinkSync('out'); } catch {}
          for (let i = 0; i < depth; i++) { process.chdir('..'); fs.rmdirSync('d'); }`);
      } catch {
        // nothing was built
      }
    }
  });

  it('refuses a path far longer than any system takes at once', async () => {
    const { repo } = await layout();
    expect(() => resolveInRepo(repo, 'a/'.repeat(3_000_000))).toThrow(/cannot be checked/); // 6 MB of pieces
  });

  it('gives up on a walk of more than 4096 steps, even through links the kernel follows', async (ctx) => {
    const { repo } = await layout();
    // Each link target is 2040 "./" pieces (4080 bytes, under the 4095 a target may hold) and then the
    // next link. The kernel reads through all three, so the 6000 steps are only a time limit here.
    const dots = './'.repeat(2040);
    try {
      await symlink(`${dots}docs/note.txt`, path.join(repo, 'l3'));
    } catch {
      ctx.skip(); // this file system takes only shorter link targets
    }
    await symlink(`${dots}l3`, path.join(repo, 'l2'));
    await symlink(`${dots}l2`, path.join(repo, 'l1'));
    expect(() => resolveInRepo(repo, 'l1')).toThrow(/cannot be checked/);
    expect(resolveInRepo(repo, 'l3')).toBe(path.join(repo, 'l3')); // one link of them is fine
  });

  it('refuses a link into a folder whose name only starts like the repo folder', async () => {
    const { base, repo } = await layout();
    await mkdir(path.join(base, 'repo2'));
    await writeFile(path.join(base, 'repo2', 'f.txt'), 'neighbour\n', 'utf8');
    await symlink('../repo2/f.txt', path.join(repo, 'x'));
    expect(() => resolveInRepo(repo, 'x')).toThrow(/through a symbolic link/);
  });

  it('leaves a path that runs through a file alone, so the system reports its own error', async () => {
    const { repo } = await layout();
    expect(resolveInRepo(repo, 'docs/note.txt/x')).toBe(path.join(repo, 'docs', 'note.txt', 'x'));
    const err = await toolWriteFile(repo, 'docs/note.txt/x', 'y').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SandboxError);
  });

  it('follows a link whose name is not valid UTF-8', async (ctx) => {
    const { repo } = await layout();
    const bad = Buffer.from([0x62, 0x61, 0x64, 0xff]); // "bad" and a byte that a string cannot hold
    try {
      await symlink('../outside', Buffer.concat([Buffer.from(repo + path.sep), bad]));
    } catch {
      ctx.skip(); // this file system only takes valid UTF-8 names
    }
    await symlink(Buffer.concat([bad, Buffer.from('/secret.txt')]), path.join(repo, 'ok'));
    expect(() => resolveInRepo(repo, 'ok')).toThrow(SandboxError);
    await expect(toolReadFile(repo, 'ok')).rejects.toThrow(SandboxError);
  });

  it('still allows links that stay inside the repo, and says where they lead', async () => {
    const { repo } = await layout();
    await symlink('docs/note.txt', path.join(repo, 'file-link'));
    await symlink('docs', path.join(repo, 'dir-link'));
    await symlink('docs/../docs/note.txt', path.join(repo, 'dotdot-link'));
    expect(resolveInRepo(repo, 'file-link')).toBe(path.join(repo, 'file-link'));
    expect(resolveInRepo(repo, 'dir-link/note.txt')).toBe(path.join(repo, 'dir-link', 'note.txt'));
    await expect(toolReadFile(repo, 'file-link')).resolves.toBe('inside\n');
    await expect(toolReadFile(repo, 'dir-link/note.txt')).resolves.toBe('inside\n');
    await expect(toolReadFile(repo, 'dotdot-link')).resolves.toBe('inside\n');
  });

  it('still lets a write create the file a link inside the repo points at', async () => {
    const { repo } = await layout();
    await symlink('docs/future.txt', path.join(repo, 'pending'));
    await expect(toolWriteFile(repo, 'pending', 'inside\n')).resolves.toBe('wrote pending');
    expect(await readFile(path.join(repo, 'docs', 'future.txt'), 'utf8')).toBe('inside\n');
  });

  it('works when the repo root is itself reached through a link, and still refuses a link out', async () => {
    const { base, repo } = await layout();
    const viaLink = path.join(base, 'repo-link');
    await symlink(repo, viaLink);
    await symlink('../outside', path.join(repo, 'out'));
    expect(resolveInRepo(viaLink, 'docs/note.txt')).toBe(path.join(viaLink, 'docs', 'note.txt'));
    await expect(toolReadFile(viaLink, 'docs/note.txt')).resolves.toBe('inside\n');
    expect(() => resolveInRepo(viaLink, 'out/secret.txt')).toThrow(SandboxError);
  });
});

describe.skipIf(!linkable)('propose_change checks the two files it writes, not only their folder (AC-4.2)', () => {
  const propose = HANDLERS.find((h) => h.schema.name === 'propose_change')!;
  const call = (repo: string) =>
    propose.handler({ repoRoot: repo, interactive: true } as never, { id: 'c1', why: 'w', what_changes: 'c', tasks: 't' });

  it('does not write through a link in the change folder, and writes nothing when one file is refused', async () => {
    for (const linked of ['proposal.md', 'tasks.md']) {
      const { repo, outside } = await layout();
      const dir = path.join(repo, 'openspec', 'changes', 'c1');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(outside, 'victim.txt'), 'ORIGINAL\n', 'utf8');
      await symlink(path.join(outside, 'victim.txt'), path.join(dir, linked));
      await expect(call(repo)).rejects.toThrow(SandboxError);
      expect(await readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('ORIGINAL\n');
      expect(existsSync(path.join(dir, linked === 'proposal.md' ? 'tasks.md' : 'proposal.md'))).toBe(false);
    }
  });

  it('still writes both files into a plain change folder', async () => {
    const { repo } = await layout();
    await expect(call(repo)).resolves.toContain('proposal written to openspec/changes/c1/');
    expect(await readFile(path.join(repo, 'openspec', 'changes', 'c1', 'tasks.md'), 'utf8')).toBe('# Tasks\n\nt\n');
  });
});

describe.skipIf(!linkable)('search does not follow symbolic links (AC-4.2)', () => {
  it('returns nothing from outside the repo, and still finds real files', async () => {
    const { repo } = await layout();
    await symlink('../outside', path.join(repo, 'out')); // a link to a folder
    await symlink('../../outside/secret.txt', path.join(repo, 'docs', 'secret-link.txt')); // a link to a file
    await writeFile(path.join(repo, 'docs', 'more.txt'), 'TOPSECRET is only a word here\n', 'utf8');
    const found = await toolSearch(repo, 'TOPSECRET');
    expect(found.map((m) => m.file)).toEqual([path.join('docs', 'more.txt')]);
  });

  it('is not stopped by a link whose target is gone, or by a link that loops', async () => {
    const { repo } = await layout();
    await symlink('docs/missing.txt', path.join(repo, 'gone'));
    await symlink('..', path.join(repo, 'docs', 'loop'));
    await symlink('docs', path.join(repo, 'alias'));
    const found = await toolSearch(repo, 'inside');
    expect(found.map((m) => m.file)).toEqual([path.join('docs', 'note.txt')]);
  });
});

describe.skipIf(!linkable)('the decision log and the constraint registry stay inside the repo (AC-4.2)', () => {
  const recordDecision = HANDLERS.find((h) => h.schema.name === 'record_decision')!;
  const recordConstraint = HANDLERS.find((h) => h.schema.name === 'record_constraint')!;
  const decide = (repo: string, text = 'kept R1 at 10k', docs = 'docs/') =>
    recordDecision.handler(
      { repoRoot: repo, config: { docs }, runId: 'r1', decisions: [], filesTouched: new Set<string>() } as never,
      { decision: text, rationale: 'EN pullup', affects: 'R1' },
    );
  const constrain = (repo: string) =>
    recordConstraint.handler(
      { repoRoot: repo, ledger: new ObligationsLedger() } as never,
      { key: 'power.sleep_uA', max: 25, source: 'docs/SPEC.md', affects: ['R1'] },
    );

  it('record_decision does not append through a link that leads out of the repo', async () => {
    const { repo, outside } = await layout();
    const log = path.join(repo, 'docs', 'DECISIONS.md');
    // the log is a link to a file outside
    await writeFile(path.join(outside, 'victim.txt'), 'ORIGINAL\n', 'utf8');
    await symlink(path.join(outside, 'victim.txt'), log);
    await expect(decide(repo)).rejects.toThrow(SandboxError);
    expect(await readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('ORIGINAL\n');
    // the log is a link to a file outside that does not exist yet: the append would create it
    await rm(log);
    await symlink('../../outside/planted.md', log);
    await expect(decide(repo)).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'planted.md'))).toBe(false);
    // the docs folder is a link to a folder outside
    await rm(log);
    await rm(path.join(repo, 'docs'), { recursive: true });
    await symlink('../outside', path.join(repo, 'docs'));
    await expect(decide(repo)).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'DECISIONS.md'))).toBe(false);
  });

  it('record_decision refuses a docs folder setting that points outside the repo', async () => {
    const { repo, outside } = await layout();
    await expect(decide(repo, 'kept R1 at 10k', '../outside/')).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'DECISIONS.md'))).toBe(false);
  });

  it('record_decision still appends to a log that is a link inside the repo', async () => {
    const { repo } = await layout();
    await mkdir(path.join(repo, 'notes'));
    await writeFile(path.join(repo, 'notes', 'log.md'), '# Decision log\n', 'utf8');
    await symlink('../notes/log.md', path.join(repo, 'docs', 'DECISIONS.md'));
    await expect(decide(repo)).resolves.toBe('decision recorded');
    expect(await readFile(path.join(repo, 'notes', 'log.md'), 'utf8')).toContain('kept R1 at 10k | why: EN pullup | affects: R1');
    expect(lstatSync(path.join(repo, 'docs', 'DECISIONS.md')).isSymbolicLink()).toBe(true);
  });

  it('record_decision keeps writing to the folder that the docs setting names, also when the setting starts with a slash', async () => {
    const { repo } = await layout();
    await mkdir(path.join(repo, 'notes'));
    for (const docs of ['notes/', '/notes/']) {
      // the setting is joined below the repo root, as it was before the check was added
      await expect(decide(repo, 'kept R1 at 10k', docs)).resolves.toBe('decision recorded');
    }
    const log = await readFile(path.join(repo, 'notes', 'DECISIONS.md'), 'utf8');
    expect(log.split('kept R1 at 10k | why: EN pullup | affects: R1').length - 1).toBe(2);
  });

  it('record_constraint does not write through a link that leads out of the repo', async () => {
    const { repo, outside } = await layout();
    const registry = path.join(repo, '.copperhead', 'constraints.json');
    await mkdir(path.dirname(registry));
    // the registry is a link to a file outside
    await writeFile(path.join(outside, 'victim.json'), '{"keep":"me"}\n', 'utf8');
    await symlink(path.join(outside, 'victim.json'), registry);
    await expect(constrain(repo)).rejects.toThrow(SandboxError);
    expect(await readFile(path.join(outside, 'victim.json'), 'utf8')).toBe('{"keep":"me"}\n');
    // the registry is a link to a file outside that does not exist yet: the write would create it
    await rm(registry);
    await symlink('../../outside/planted.json', registry);
    await expect(constrain(repo)).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'planted.json'))).toBe(false);
    // the .copperhead folder is a link to a folder outside
    await rm(registry);
    await rm(path.dirname(registry), { recursive: true });
    await symlink('../outside', path.dirname(registry));
    await expect(constrain(repo)).rejects.toThrow(SandboxError);
    expect(existsSync(path.join(outside, 'constraints.json'))).toBe(false);
  });

  it('record_constraint refuses before it reads what the link leads to, so its error shows nothing of that file', async () => {
    const { repo } = await layout();
    await mkdir(path.join(repo, '.copperhead'));
    await symlink(path.join(repo, '..', 'outside', 'secret.txt'), path.join(repo, '.copperhead', 'constraints.json')); // not JSON: reading it would fail with a message that quotes it
    const err = await constrain(repo).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(SandboxError);
    expect(err?.message).not.toContain('TOPSECRET');
  });

  it('record_constraint still records into a registry that is a link inside the repo', async () => {
    const { repo } = await layout();
    await mkdir(path.join(repo, '.copperhead'));
    await mkdir(path.join(repo, 'shared'));
    await writeFile(path.join(repo, 'shared', 'constraints.json'), '{}\n', 'utf8');
    await symlink('../shared/constraints.json', path.join(repo, '.copperhead', 'constraints.json'));
    await expect(constrain(repo)).resolves.toContain('constraint power.sleep_uA recorded');
    const saved = JSON.parse(await readFile(path.join(repo, 'shared', 'constraints.json'), 'utf8')) as Record<string, { max: number }>;
    expect(saved['power.sleep_uA']?.max).toBe(25);
    expect(lstatSync(path.join(repo, '.copperhead', 'constraints.json')).isSymbolicLink()).toBe(true);
  });

  it('the rewrite of the registry at the start of a run is refused through a link that leads out too', async () => {
    const { repo, outside } = await layout();
    await mkdir(path.join(repo, '.copperhead'));
    const deferred = JSON.stringify({ k: { source: 's', affects: ['schematic check'], deferred: ['schematic check'] } }) + '\n';
    await writeFile(path.join(outside, 'victim.json'), deferred, 'utf8');
    await symlink(path.join(outside, 'victim.json'), path.join(repo, '.copperhead', 'constraints.json'));
    const config = { schematic: 'a.kicad_sch', board: null, docs: 'docs/' }; // the schematic exists now, so the deferred item re-opens and the registry is saved
    await expect(reopenDeferredAffects(repo, config, () => undefined)).rejects.toThrow(SandboxError);
    expect(await readFile(path.join(outside, 'victim.json'), 'utf8')).toBe(deferred);
  });
});
