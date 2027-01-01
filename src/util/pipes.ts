/**
 * Node writes to a pipe without blocking: what does not fit the pipe's buffer
 * (64 KiB on Linux) waits in memory, and the `process.exit` every command ends
 * with drops it, so `copperhead --json parts check | jq` read cut-off JSON.
 * Blocking writes finish before the next line runs. Files and terminals already
 * write synchronously; only a pipe's handle has setBlocking.
 *
 * `copperhead mcp` is the exception. It is a long-lived server: stdout is its
 * JSON-RPC channel and stderr its log, and it never ends with a `process.exit`
 * that could drop output. A blocking write there would freeze the whole server
 * (every tool call included) as soon as a host stopped reading its stderr log,
 * so its pipes keep Node's default.
 */

/** Commands whose pipes keep Node's non-blocking writes. */
export const NON_BLOCKING_COMMANDS: ReadonlySet<string> = new Set(['mcp']);

interface PipeStream {
  _handle?: { setBlocking?: (on: boolean) => void } | null;
}

/** Make `streams` block on a pipe unless `command` is a long-lived server. Returns whether it did. */
export function blockPipeWrites(command: string, streams: readonly unknown[] = [process.stdout, process.stderr]): boolean {
  if (NON_BLOCKING_COMMANDS.has(command)) return false;
  for (const stream of streams) (stream as PipeStream)._handle?.setBlocking?.(true);
  return true;
}
