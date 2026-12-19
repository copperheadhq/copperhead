import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The CLI in its own process; `closeStdout` is a reader such as `head` going away. */
function startCli(repo: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--plain', '--repo', repo, ...args], {
    cwd: ROOT,
    env: { ...process.env, NO_COLOR: '1', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  return {
    firstOutput: once(child.stdout, 'data'),
    closeStdout: () => child.stdout.destroy(),
    kill: () => child.kill('SIGKILL'),
    ended: once(child, 'close').then(([code]) => ({ code: code as number | null, stderr })),
  };
}

describe('a reader that closes the pipe early', () => {
  it('check still exits with its own verdict', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      // check prints the ERC line, then spends a while in kicad-cli before it writes again
      const check = async () => {
        const cli = startCli(repo, ['check']);
        await cli.firstOutput;
        cli.closeStdout();
        return cli.ended;
      };
      expect(await check()).toEqual({ code: 0, stderr: '' });

      await rename(path.join(repo, 'hardware/open-key.kicad_pcb'), path.join(repo, 'hardware/moved.kicad_pcb'));
      expect(await check()).toEqual({ code: 1, stderr: '' });
    } finally {
      await cleanup();
    }
  }, 120_000);

  /** A scripted `do` run whose reader goes away just before the model calls `closeBefore`. */
  async function doRun(closeBefore: string, flags: string[]) {
    const { repo, cleanup } = await tempFixtureRepo();
    const pro = path.join(repo, 'hardware/open-key.kicad_pro');
    const turns: [string, Record<string, unknown>][] = [
      ['propose_change', { id: 'wider-clearance', why: 'x', what_changes: '- x', tasks: '- [ ] x' }],
      ['validate_change', {}],
      ['edit_file', { path: 'hardware/open-key.kicad_pro', old_string: '"clearance": 0.2,', new_string: '"clearance": 0.6,' }],
      ['finish', { outcome: 'refuse', summary: 'not possible on this board' }],
    ];
    let turn = 0;
    let atFinish = '';
    let cli: ReturnType<typeof startCli> | undefined;
    const server = createServer(async (req, res) => {
      for await (const _ of req);
      const [name, args] = turns[Math.min(turn++, turns.length - 1)]!;
      if (name === 'finish') atFinish = await readFile(pro, 'utf8');
      if (name === closeBefore) cli!.closeStdout();
      const call = { id: `c${turn}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }] }),
      );
    });
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      await execa('git', ['add', '-A'], { cwd: repo });
      await execa('git', ['commit', '-qm', 'docs'], { cwd: repo });
      const before = await readFile(pro, 'utf8');
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      cli = startCli(repo, ['do', 'widen the clearance', '--model', 'compat:scripted', ...flags], {
        COPPERHEAD_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      });
      const late = setTimeout(cli.kill, 90_000);
      const { code, stderr } = await cli.ended;
      clearTimeout(late);
      const runs = path.join(repo, '.copperhead', 'runs');
      const [run] = await readdir(runs);
      return { code, stderr, before, atFinish, after: await readFile(pro, 'utf8'), runFiles: await readdir(path.join(runs, run!)) };
    } finally {
      server.close();
      await cleanup();
    }
  }

  it('do still rolls its edits back and writes its summary', async () => {
    const run = await doRun('finish', []);
    expect(run.stderr).not.toContain('EPIPE');
    expect(run.atFinish).toContain('"clearance": 0.6,');
    expect(run.after).toBe(run.before);
    expect(run.runFiles).toContain('summary.md');
  }, 120_000);

  it('do --interactive takes an approval nobody can see as a no', async () => {
    const run = await doRun('validate_change', ['--interactive']);
    // null is the kill above: the run was still waiting for an answer
    expect(run.code).not.toBeNull();
    expect(run.atFinish).toBe(run.before);
    expect(run.runFiles).toContain('summary.md');
  }, 120_000);
});
