import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitPreflight, isGitRepo, ownershipRefusal, safeDirectoryCommand } from '../src/util/git.js';
import { formatGitInspect } from '../src/commands/repl-inspect.js';
import { statusText } from '../src/commands/repl.js';
import { PreflightError } from '../src/util/preflight.js';
import { tempFixtureRepo } from './helpers.js';

// A repository another user owns (a Docker bind mount, a WSL checkout, a CI
// container) makes git refuse every command in it with "detected dubious
// ownership" (git 2.35.2 and later). isGitRepo() turned that failure into false,
// so the run was refused as "not a git repository" with `git init` as the fix,
// which cannot help: the repository is there.
//
// These tests need git to behave as if another user owned the directory, and a
// second user account cannot be assumed. git's own test suite does it with
// GIT_TEST_ASSUME_DIFFERENT_OWNER=1 (t0033-safe-directory), a hook that comes
// with the ownership check itself and is not a supported interface. Whether the
// git on this machine honours it is probed once; the tests skip when it does not.

const ENV_KEYS = ['GIT_TEST_ASSUME_DIFFERENT_OWNER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT'];

/** The hook, plus an empty global config: a `safe.directory = *` there would defeat it. */
function otherOwnerEnv(emptyConfig: string): Record<string, string> {
  return {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0',
  };
}

function gitHonoursTheHook(): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), 'ch-owner-probe-'));
  try {
    const emptyConfig = path.join(dir, 'empty-gitconfig');
    writeFileSync(emptyConfig, '');
    execFileSync('git', ['init', '-q', dir]);
    const res = spawnSync('git', ['rev-parse', '--git-dir'], {
      cwd: dir,
      encoding: 'utf8',
      // untranslated, like ownershipRefusal: a translated message must not skip the behavior tests
      env: { ...process.env, ...otherOwnerEnv(emptyConfig), LC_ALL: 'C' },
    });
    return res.status !== 0 && /dubious ownership/.test(res.stderr);
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hookWorks = gitHonoursTheHook();
// git reports Windows paths its own way; the quoting for Windows is covered by the safeDirectoryCommand cases below
const canCheckPaths = hookWorks && process.platform !== 'win32';

let saved: Record<string, string | undefined> = {};
const scratch: string[] = [];

/** From here on every git call this process makes treats the directories as owned by someone else. */
function assumeAnotherOwner(): void {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const dir = mkdtempSync(path.join(tmpdir(), 'ch-owner-'));
  scratch.push(dir);
  const emptyConfig = path.join(dir, 'empty-gitconfig');
  writeFileSync(emptyConfig, '');
  Object.assign(process.env, otherOwnerEnv(emptyConfig));
}

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saved = {};
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function refusal(repo: string): Promise<PreflightError> {
  const err = await gitPreflight(repo).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PreflightError);
  return err as PreflightError;
}

describe('a repository git will not open because another user owns it', () => {
  it.skipIf(!canCheckPaths)('is refused for what it is, with git\'s own safe.directory line, not as a missing repository', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      assumeAnotherOwner();
      expect(await isGitRepo(repo)).toBe(false); // what the old message was built on

      const err = await refusal(repo);

      expect(err.reason).toMatch(/dubious ownership/);
      expect(err.message).not.toMatch(/not a git repository|git init/);
      expect(err.message).toMatch(/why it failed: .*another user/);
      // the exact command git advises, for the directory git named; copperhead does not run it
      expect(err.remedy[0]).toBe(`git config --global --add safe.directory ${realpathSync(repo)}`);
      expect(err.remedy[err.remedy.length - 1]).toBe('rerun the same copperhead command');
    } finally {
      await cleanup();
    }
  });

  it.skipIf(!canCheckPaths)('quotes a path with a space in the line it gives', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'ch own '));
    scratch.push(parent);
    execFileSync('git', ['init', '-q', parent]);
    assumeAnotherOwner();

    const err = await refusal(parent);

    expect(err.remedy[0]).toBe(`git config --global --add safe.directory '${realpathSync(parent)}'`);
  });

  it.skipIf(!canCheckPaths)('names the repository git reports when copperhead was pointed at a folder inside it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      assumeAnotherOwner();

      const err = await refusal(path.join(repo, 'hardware'));

      expect(err.remedy[0]).toBe(`git config --global --add safe.directory ${realpathSync(repo)}`);
    } finally {
      await cleanup();
    }
  });

  it.skipIf(!canCheckPaths)('ownershipRefusal says nothing about a healthy repository or a folder with no repository', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const bare = mkdtempSync(path.join(tmpdir(), 'ch-norepo-'));
    scratch.push(bare);
    try {
      expect(await ownershipRefusal(repo)).toBeNull();
      assumeAnotherOwner();
      expect(await ownershipRefusal(bare)).toBeNull();
      expect(await ownershipRefusal(repo)).toEqual({
        message: `detected dubious ownership in repository at '${realpathSync(repo)}'`,
        dir: realpathSync(repo),
      });
    } finally {
      await cleanup();
    }
  });

  it.skipIf(!canCheckPaths)('a folder with no repository is still refused as one, with git init as the fix', async () => {
    const bare = mkdtempSync(path.join(tmpdir(), 'ch-norepo-'));
    scratch.push(bare);
    assumeAnotherOwner();

    const err = await refusal(bare);

    expect(err.reason).toMatch(/not a git repository/);
    expect(err.remedy[0]).toBe('git init');
  });

  it.skipIf(!canCheckPaths)('the shell\'s /git view says why git will not open it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      assumeAnotherOwner();

      const view = await formatGitInspect(repo);

      expect(view).toMatch(/dubious ownership/);
      expect(view).not.toMatch(/not a repository/);
    } finally {
      await cleanup();
    }
  });

  it.skipIf(!canCheckPaths)('the shell\'s /status says why git will not open it', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      assumeAnotherOwner();

      const text = await statusText({ repoRoot: repo, model: 'gpt-5', modelSource: 'flag', version: '0.0.0', kicadCliVersion: '9.0.0' });

      expect(text).toMatch(/dubious ownership/);
      expect(text).not.toMatch(/not a git repository/);
    } finally {
      await cleanup();
    }
  });
});

describe('safeDirectoryCommand', () => {
  const base = 'git config --global --add safe.directory';

  it('leaves a plain path bare', () => {
    expect(safeDirectoryCommand('/srv/project', 'linux')).toBe(`${base} /srv/project`);
  });

  it('single-quotes a path with a space or a quote for sh', () => {
    expect(safeDirectoryCommand('/srv/my project', 'linux')).toBe(`${base} '/srv/my project'`);
    expect(safeDirectoryCommand("/srv/it's here", 'darwin')).toBe(`${base} '/srv/it'\\''s here'`);
    expect(safeDirectoryCommand('/srv/$HOME', 'linux')).toBe(`${base} '/srv/$HOME'`);
  });

  it('writes a Windows path with forward slashes, double-quoted when it needs quoting', () => {
    expect(safeDirectoryCommand('C:\\work\\proj', 'win32')).toBe(`${base} C:/work/proj`);
    expect(safeDirectoryCommand('C:\\Work\\My Project', 'win32')).toBe(`${base} "C:/Work/My Project"`);
  });

  it('never leaves a PowerShell expression live in a Windows path: $ and backtick get single quotes', () => {
    const tick = String.fromCharCode(96);
    expect(safeDirectoryCommand('C:\\work\\$(whoami)', 'win32')).toBe(`${base} 'C:/work/$(whoami)'`);
    expect(safeDirectoryCommand('C:\\work\\a' + tick + 'b c', 'win32')).toBe(base + " 'C:/work/a" + tick + "b c'");
    expect(safeDirectoryCommand("C:\\work\\it's $x", 'win32')).toBe(`${base} 'C:/work/it''s $x'`);
  });
});
