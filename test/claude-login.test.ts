import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { pickModel } from '../src/util/select.js';

const run = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: run }));

afterEach(() => {
  run.mockReset();
  vi.unstubAllEnvs();
});

const status = (loggedIn: boolean) => ({ stdout: JSON.stringify({ loggedIn }) });
function choose(answer = '\r', token?: string) {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', token);
  async function* key(value: string) { yield value; }
  return pickModel({
    keys: key('\r'), nextKeys: () => key(answer),
    input: new PassThrough() as unknown as NodeJS.ReadStream,
    output: new PassThrough() as unknown as NodeJS.WriteStream,
  });
}

it('leaves an explicit token to the SDK', async () => {
  expect(await choose('\r', 'configured')).toBe('claude-code');
  expect(run).not.toHaveBeenCalled();
});

it('treats an empty token as unset and offers login', async () => {
  run.mockResolvedValueOnce(status(false)).mockRejectedValueOnce(new Error('cancelled'));
  expect(await choose('\x1b', '')).toBeNull();
  expect(run.mock.calls[0]?.[1]).toEqual(['auth', 'status', '--json']);
});

it('skips login for a saved session or unavailable CLI', async () => {
  run.mockResolvedValueOnce(status(true)).mockRejectedValueOnce(new Error('ENOENT'));
  expect(await choose()).toBe('claude-code');
  expect(await choose()).toBe('claude-code');
  expect(run).toHaveBeenCalledTimes(2);
});

it('cancels without launching login', async () => {
  run.mockResolvedValueOnce(status(false));
  expect(await choose('\x1b')).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([true, false])('checks login again before switching (loggedIn=%s)', async loggedIn => {
  run.mockResolvedValueOnce(status(false)).mockResolvedValueOnce({}).mockResolvedValueOnce(status(loggedIn));
  expect(await choose()).toBe(loggedIn ? 'claude-code' : null);
  expect(run.mock.calls.map(call => call[1])).toEqual([
    ['auth', 'status', '--json'], ['auth', 'login'], ['auth', 'status', '--json'],
  ]);
  expect(run.mock.calls[1]?.[2]).toEqual({ stdio: 'inherit' });
});

it('keeps the current selection on login failure', async () => {
  run.mockResolvedValueOnce(status(false)).mockRejectedValueOnce(new Error('cancelled'));
  expect(await choose()).toBeNull();
});
