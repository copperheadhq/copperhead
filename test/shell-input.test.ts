import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { truncateVisible, visibleWidth, wrapSpans, wrapVisible } from '../src/agent/box.js';
import { TerminalDock } from '../src/util/dock.js';
import { promptWithSlashHints } from '../src/util/live-prompt.js';
import { SLASH_COMMANDS } from '../src/commands/repl.js';
import { selectMenu } from '../src/util/select.js';
import { setColorEnabled } from '../src/agent/theme.js';

type Out = NodeJS.WriteStream & { written: string; columns: number; rows: number };

function fakeOut(columns = 60): Out {
  const out = new EventEmitter() as unknown as Out;
  Object.assign(out, { written: '', columns, rows: 24 });
  out.write = ((s: string) => {
    out.written += s;
    return true;
  }) as Out['write'];
  return out;
}

/**
 * Type `text` and submit it. `frame` is what the last keypress painted; `idle`
 * is what got painted while the prompt then waited and `meanwhile` ran.
 */
async function type(
  out: Out,
  text: string | string[],
  meanwhile: () => void = () => {},
  extra: Partial<Parameters<typeof promptWithSlashHints>[0]> = {},
): Promise<{ frame: string; idle: string; line: string | null }> {
  const keys = [...text];
  let mark = 0;
  let frame = '';
  let idle = '';
  const line = await promptWithSlashHints({
    prompt: '> ',
    commands: SLASH_COMMANDS,
    aliases: ['/exit', '/q'],
    output: out,
    ...extra,
    readKey: async () => {
      const k = keys.shift();
      if (k !== undefined) {
        if (!keys.length) mark = out.written.length;
        return k;
      }
      frame = out.written.slice(mark);
      const before = out.written.length;
      meanwhile();
      idle = out.written.slice(before);
      return '\r';
    },
  });
  return { frame, idle, line };
}

beforeEach(() => setColorEnabled(false));

describe('terminal column width', () => {
  it('counts wide characters as two columns and combining marks as none', () => {
    expect(visibleWidth('abc')).toBe(3);
    expect(visibleWidth('日本語')).toBe(6);
    expect(visibleWidth('🔌')).toBe(2);
    expect(visibleWidth('é')).toBe(1);
  });

  it('wraps and truncates by columns without splitting a character', () => {
    const lines = wrapSpans([{ text: 'a日本語テキストEND' }], 8);
    for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(8);
    expect(lines.join('')).toBe('a日本語テキストEND');
    expect(truncateVisible('日本語', 5)).toBe('日本');
  });

  it('measures and wraps plain history text without the slow segmenter', () => {
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
    const rows = wrapVisible(`\x1b[2m  → edit_file · ${'x'.repeat(40)}…\x1b[0m`, 20);
    expect(segment).not.toHaveBeenCalled();
    expect(rows.map(visibleWidth)).toEqual([20, 20, 17]);
    segment.mockRestore();
  });

  it('paints no dock row wider than the terminal for a long wide-character line', async () => {
    const { frame } = await type(fakeOut(30), `${'日本語テキスト'.repeat(4)}END`);
    // each dock row follows an erase-line; count its columns independently
    const rows = frame.split('\x1b[2K').slice(1).map((r) => r.split('\x1b')[0]!);
    const columns = (r: string): number => [...r].reduce((n, c) => n + (/[\u3000-\u9fff]/.test(c) ? 2 : 1), 0);
    for (const r of rows) expect(columns(r)).toBeLessThanOrEqual(29);
    expect(rows.join('')).toContain('END');
  });
});

describe('slash menu', () => {
  for (const typed of ['/explain U1', '/exit']) {
    it(`does not call "${typed}" unmatched, and submits it unchanged`, async () => {
      const { frame, line } = await type(fakeOut(), typed);
      expect(frame).not.toContain('no matching commands');
      expect(line).toBe(typed);
    });
  }

  it('still says so for an unknown command', async () => {
    expect((await type(fakeOut(), '/zzz')).frame).toContain('no matching commands');
  });
});

describe('terminal resize', () => {
  it('redraws the input box at the new width without waiting for a key', async () => {
    const out = fakeOut(60);
    const { idle } = await type(out, 'hello', () => {
      out.columns = 30;
      out.emit('resize');
    });
    expect(idle).toContain('─'.repeat(29));
    expect(idle).not.toContain('─'.repeat(30));
    expect(idle).toContain('hello');
  });
});

describe('option picker during a resize', () => {
  it('paints itself again without waiting for a key', async () => {
    const out = fakeOut(60);
    let afterResize = '';
    async function* keys(): AsyncGenerator<string> {
      const before = out.written.length;
      out.emit('resize');
      afterResize = out.written.slice(before);
      yield '\r';
    }
    await selectMenu({ title: 'Pick one', items: [{ value: 'a', label: 'a' }], output: out, keys: keys() });
    expect(afterResize).toContain('Pick one');
    expect(out.listenerCount('resize')).toBe(0);
  });
});

describe('option picker at startup, where nothing else clears the screen', () => {
  // Title, key help, blank, one item, blank: the item row is 44 columns, so it takes three rows at 20.
  const items = [{ value: 'a', label: 'a', description: 'x'.repeat(30) }];
  const resized = async (clearedOnResize: boolean): Promise<string> => {
    const out = fakeOut(80);
    let after = '';
    const keys = async function* (): AsyncGenerator<string> {
      const mark = out.written.length;
      out.columns = 20;
      out.emit('resize');
      after = out.written.slice(mark);
      yield '\x1b';
    };
    await selectMenu({ title: 'Pick one', items, output: out, keys: keys(), clearedOnResize });
    return after;
  };

  it('moves up over the re-wrapped old copy before painting again', async () => {
    // At 20 columns: title 1, key help (36) 2, blank 1, item 3, blank 1.
    expect(await resized(false)).toMatch(/^\x1b\[8A\r\x1b\[J/);
  });

  it('only paints when the caller already cleared the screen', async () => {
    expect(await resized(true)).not.toMatch(/\x1b\[\d+A/);
  });
});

describe('emoji clusters', () => {
  it('measures one cluster as one double-width character', () => {
    for (const e of ['❤️', '👨‍👩‍👧', '👍🏽', '🇮🇳', '1️⃣']) expect(visibleWidth(e), e).toBe(2);
    expect(visibleWidth('❤')).toBe(1);
  });

  it('never splits a cluster, and backspace removes all of it', async () => {
    expect(wrapSpans([{ text: 'ab👨‍👩‍👧' }], 3)).toEqual(['ab', '👨‍👩‍👧']);
    expect((await type(fakeOut(), ['a', ...'👨‍👩‍👧'.split(''), '\x7f'])).line).toBe('a');
  });
});

describe('what a resize puts back', () => {
  const shrink = (out: Out) => () => {
    out.columns = 30;
    out.emit('resize');
  };

  it('re-wraps a long history line, keeping its colour', async () => {
    const rows = wrapVisible('\x1b[2mabcdefgh\x1b[0m!', 3);
    expect(rows).toEqual(['\x1b[2mabc\x1b[0m', '\x1b[2mdef\x1b[0m', '\x1b[2mgh\x1b[0m!']);
    const out = fakeOut(60);
    const { idle } = await type(out, 'x', shrink(out), { history: () => [`${'y'.repeat(50)}END`] });
    expect(idle).toContain('END');
  });

  it('does not bring back lines cleared from the screen', async () => {
    const out = fakeOut(60);
    const { idle } = await type(out, 'x', shrink(out), {
      history: () => ['OLD', 'NEW'],
      screen: () => ['NEW'],
    });
    expect(idle).toContain('NEW');
    expect(idle).not.toContain('OLD');
  });

  it('waits while a question is being asked, then redraws once', async () => {
    const out = fakeOut(60);
    const dock = new TerminalDock(out);
    let redraws = 0;
    dock.watchResize(() => redraws++);
    await dock.holdResize(async () => {
      out.emit('resize');
      out.emit('resize');
      expect(redraws).toBe(0);
    });
    expect(redraws).toBe(1);
    dock.release();
  });
});
