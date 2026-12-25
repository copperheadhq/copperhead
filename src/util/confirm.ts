import { createInterface } from 'node:readline/promises';
import { interruptOwned } from './interrupt.js';

/**
 * A yes/no question on the terminal. Aborting `signal` closes it, so an
 * abandoned question stops reading input, and answers "no".
 */
export async function confirmTty(
  question: string,
  signal?: AbortSignal,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<boolean> {
  const rl = createInterface({ input, output });
  // readline swallows Ctrl+C while it reads; hand it to the run that can roll back.
  if (interruptOwned()) {
    rl.on('SIGINT', () => {
      // Emitted in this tick: a signal sent through the OS can arrive after the
      // closed readline has left nothing to keep the process alive.
      process.emit('SIGINT', 'SIGINT');
      rl.close();
    });
  }
  try {
    const answer = await rl.question(`${question} [y/N] `, signal ? { signal } : {});
    return /^y(es)?$/i.test(answer.trim());
  } catch (err) {
    if (signal?.aborted) return false;
    throw err;
  } finally {
    rl.close();
  }
}
