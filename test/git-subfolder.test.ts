import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { applyFailedRun, changedFiles, commitAll, fileAtCommit, preserveFailedRun, restore, snapshot } from '../src/util/git.js';

// git prints some paths from the top of the repo and others from the folder it
// runs in. They only differ when the project is a folder inside a bigger repo.

let top: string;
beforeEach(async () => {
  top = await mkdtemp(path.join(tmpdir(), 'copperhead-subfolder-'));
});
afterEach(async () => {
  await rm(top, { recursive: true, force: true });
});

async function project(folder: string): Promise<string> {
  const repo = path.join(top, folder);
  await mkdir(path.join(repo, 'docs'), { recursive: true });
  await writeFile(path.join(top, 'main.c'), 'int main;\n');
  await writeFile(path.join(repo, 'board.txt'), 'v1\n');
  const git = (...args: string[]) => execa('git', args, { cwd: top });
  await git('init', '-q');
  await git('config', 'user.name', 'test');
  await git('config', 'user.email', 'test@example.com');
  await git('add', '-A');
  await git('commit', '-qm', 'init');
  return repo;
}

describe.each(['.', 'hardware'])('a failed run in a project at %s', (folder) => {
  it.each(['docs/SPEC.md', 'docs/µC-notes.md'])('puts the draft %s back', async (draft) => {
    const repo = await project(folder);
    const before = await snapshot(repo);
    await writeFile(path.join(repo, draft), 'the draft\n');
    await preserveFailedRun(repo, 'r1');
    await restore(repo, before);
    expect(existsSync(path.join(repo, draft))).toBe(false);

    const applied = await applyFailedRun(repo, 'r1');
    expect(applied.ok).toBe(true);
    expect(applied.files).toContain(draft);
    expect(await readFile(path.join(repo, draft), 'utf8')).toBe('the draft\n');
  });

  it('keeps the work the user had in the rest of the repo', async () => {
    const repo = await project(folder);
    await writeFile(path.join(top, 'notes.txt'), 'my notes\n');
    await writeFile(path.join(top, 'main.c'), 'int edited;\n');
    const before = await snapshot(repo);
    await writeFile(path.join(repo, 'docs/SPEC.md'), 'the draft\n');
    await preserveFailedRun(repo, 'r1');
    await restore(repo, before);
    await applyFailedRun(repo, 'r1');
    expect(await readFile(path.join(top, 'notes.txt'), 'utf8')).toBe('my notes\n');
    expect(await readFile(path.join(top, 'main.c'), 'utf8')).toBe('int edited;\n');
  });

  it('reads and lists files by their path in the project', async () => {
    const repo = await project(folder);
    expect(await fileAtCommit(repo, 'HEAD', 'board.txt')).toBe('v1\n');
    await writeFile(path.join(repo, 'board.txt'), 'v2\n');
    await writeFile(path.join(repo, 'docs/µC-notes.md'), 'new\n');
    expect((await changedFiles(repo, 'HEAD')).sort()).toEqual(['board.txt', 'docs/µC-notes.md']);
  });
});

it('commits only the project when the project is a subfolder', async () => {
  const repo = await project('hardware');
  await writeFile(path.join(top, 'main.c'), 'int main(void);\n');
  await writeFile(path.join(repo, 'docs', 'SPEC.md'), 'the spec\n');
  expect(await changedFiles(repo, 'HEAD')).toEqual(['docs/SPEC.md']);
  await commitAll(repo, 'copperhead: test');
  const { stdout } = await execa('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: top });
  // commitAll also writes the project's .gitignore lines
  expect(stdout.split('\n').filter(Boolean).sort()).toEqual(['hardware/.gitignore', 'hardware/docs/SPEC.md']);
  const { stdout: status } = await execa('git', ['status', '--porcelain'], { cwd: top });
  expect(status).toContain('main.c');
});

it('leaves an edit the user staged outside the project out of the commit', async () => {
  const repo = await project('hardware');
  await writeFile(path.join(top, 'main.c'), 'int main(void);\n');
  await execa('git', ['add', '--', 'main.c'], { cwd: top });
  await writeFile(path.join(repo, 'docs', 'SPEC.md'), 'the spec\n');
  await commitAll(repo, 'copperhead: test');
  const { stdout } = await execa('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: top });
  expect(stdout.split('\n').filter(Boolean).sort()).toEqual(['hardware/.gitignore', 'hardware/docs/SPEC.md']);
  const { stdout: staged } = await execa('git', ['diff', '--cached', '--name-only'], { cwd: top });
  expect(staged).toBe('main.c');
});
