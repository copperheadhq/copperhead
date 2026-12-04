/**
 * Ctrl+C handling for a run that can be rolled back: the first signal aborts the
 * run, which restores its snapshot; a second one forces the process to exit.
 * While a scope is open, the terminal-restoring SIGINT handlers stand aside.
 */

export type InterruptSignal = 'SIGINT' | 'SIGTERM';

/** One keypress can arrive twice (the shell forwards it while readline also reads it). */
const SAME_PRESS_MS = 100;

const EXIT_CODE: Record<InterruptSignal, number> = { SIGINT: 130, SIGTERM: 143 };

export const interruptExitCode = (sig: InterruptSignal): number => EXIT_CODE[sig];

let owners = 0;

/** Whether an open scope is handling signals, so no other handler may exit the process. */
export const interruptOwned = (): boolean => owners > 0;

export interface InterruptScope {
  signal: AbortSignal;
  /** The signal that aborted the run, or null. */
  received(): InterruptSignal | null;
  dispose(): void;
}

export function interruptScope(opts: {
  notify: (line: string) => void;
  exit?: (code: number) => void;
  now?: () => number;
}): InterruptScope {
  const exit = opts.exit ?? ((code) => process.exit(code));
  const now = opts.now ?? Date.now;
  const stop = new AbortController();
  let first: { sig: InterruptSignal; at: number } | null = null;
  const on = (sig: InterruptSignal): void => {
    if (!first) {
      first = { sig, at: now() };
      opts.notify('interrupting: stopping the run (press ctrl+c again to force quit)');
      stop.abort();
      return;
    }
    if (now() - first.at < SAME_PRESS_MS) return;
    // Registered now, so it prints after the handlers that restore the terminal.
    process.once('exit', () => {
      process.stderr.write('copperhead: forced quit; the working tree may be partly edited (check git status)\n');
    });
    exit(EXIT_CODE[sig]);
  };
  const onInt = (): void => on('SIGINT');
  const onTerm = (): void => on('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  owners++;
  let open = true;
  return {
    signal: stop.signal,
    received: () => first?.sig ?? null,
    dispose: () => {
      if (!open) return;
      open = false;
      owners--;
      process.removeListener('SIGINT', onInt);
      process.removeListener('SIGTERM', onTerm);
    },
  };
}

/** `work`, or a rejection as soon as `signal` aborts. The abandoned work is left to settle unheard. */
export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('interrupted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
