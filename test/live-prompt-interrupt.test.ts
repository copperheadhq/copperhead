import { describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { KeyReader, interruptSelf, type InterruptTarget } from '../src/util/live-prompt.js';

function fakeProc(hasListener: boolean): InterruptTarget & {
  kill: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
  exit: ReturnType<typeof vi.fn>;
} {
  return {
    pid: 4242,
    kill: vi.fn(),
    emit: vi.fn(() => hasListener),
    exit: vi.fn() as never,
  };
}

describe('interruptSelf', () => {
  it('sends a real SIGINT on POSIX', () => {
    const p = fakeProc(true);
    interruptSelf('linux', p);
    expect(p.kill).toHaveBeenCalledWith(4242, 'SIGINT');
    expect(p.emit).not.toHaveBeenCalled();
  });

  it('on Windows raises the SIGINT event instead of a hard kill, so handlers run', () => {
    const p = fakeProc(true);
    interruptSelf('win32', p);
    expect(p.kill).not.toHaveBeenCalled();
    expect(p.emit).toHaveBeenCalledWith('SIGINT', 'SIGINT');
    expect(p.exit).not.toHaveBeenCalled();
  });

  it('on Windows exits 130 when no SIGINT handler is installed', () => {
    const p = fakeProc(false);
    interruptSelf('win32', p);
    expect(p.exit).toHaveBeenCalledWith(130);
  });
});

describe('KeyReader while an agent turn runs', () => {
  function press(platform: NodeJS.Platform): { killed: boolean; handled: boolean } {
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform });
    let handled = false;
    const onSigint = (): void => {
      handled = true;
    };
    process.once('SIGINT', onSigint);
    const reader = new KeyReader(input);
    try {
      reader.pause();
      input.emit('data', '\x03');
    } finally {
      reader.close();
      process.off('SIGINT', onSigint);
      Object.defineProperty(process, 'platform', real);
    }
    const killed = kill.mock.calls.length > 0;
    kill.mockRestore();
    return { killed, handled };
  }

  it('on Windows, Ctrl+C reaches the SIGINT handler and is not a hard kill', () => {
    expect(press('win32')).toEqual({ killed: false, handled: true });
  });

  it('on POSIX, Ctrl+C is still a real signal to this process', () => {
    expect(press('linux')).toEqual({ killed: true, handled: false });
  });
});
