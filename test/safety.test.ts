import { describe, it, expect, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveInRepo, SandboxError, isKicadFile } from '../src/util/paths.js';
import { redactSecrets } from '../src/util/redact.js';
import { MAX_RETRY_AFTER_MS, retryAfterMs, withRetry } from '../src/util/retry.js';
import { toolReadFile, toolWriteFile, toolEditFile, toolSearch } from '../src/agent/filetools.js';
import { Transcript } from '../src/agent/transcript.js';
import { isDirty, hasCommits, snapshot, restore } from '../src/util/git.js';
import { PreflightError } from '../src/util/preflight.js';
import { tempFixtureRepo } from './helpers.js';
import { execa } from 'execa';

describe('path sandbox (AC-4.2)', () => {
  it('rejects traversal outside the repo root', () => {
    expect(() => resolveInRepo('/repo', '../../etc/hosts')).toThrow(SandboxError);
    expect(() => resolveInRepo('/repo', '/etc/hosts')).toThrow(SandboxError);
  });

  it('accepts repo-relative paths including the root itself', () => {
    expect(resolveInRepo('/repo', 'docs/BOM.md')).toBe(path.resolve('/repo', 'docs/BOM.md'));
    expect(resolveInRepo('/repo', '.')).toBe(path.resolve('/repo'));
  });

  it('does not treat sibling dirs with a shared prefix as inside', () => {
    expect(() => resolveInRepo('/repo', '../repo-evil/x')).toThrow(SandboxError);
  });
});

describe('secret redaction (AC-4.1)', () => {
  it('redacts sk- keys and bearer tokens', () => {
    const input = 'key=sk-abc123DEF456ghi789jkl012 Authorization: Bearer abcdefghijklmnop123456';
    const out = redactSecrets(input);
    expect(out).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
    expect(out).toContain('[REDACTED]');
  });

  it('redacts registry and forge tokens, not just model keys', () => {
    // Synthetic tokens: correct shape, never valid.
    const input = [
      'npm_0000000000000000000000000000000000AA',
      'ghp_0000000000000000000000000000000000BB',
      'github_pat_0000000000000000000000_CCCC',
    ].join(' ');
    const out = redactSecrets(input);
    expect(out).not.toMatch(/npm_[A-Za-z0-9]{36,}/);
    expect(out).not.toMatch(/gh[pousr]_[A-Za-z0-9]{36,}/);
    expect(out).not.toMatch(/github_pat_/);
    expect(out).toBe('[REDACTED] [REDACTED] [REDACTED]');
  });

  it('redacts a base64 bearer token whole, leaving no tail', () => {
    // Synthetic token: correct shape, never valid. Standard base64 uses +, /
    // and =; a charset that stops at the first one writes the rest to disk.
    const input = 'Bearer ABCDEFGHIJKLMNOP+SECRETTAILabcdef/MORESECRET=';
    const out = redactSecrets(input);

    expect(out).toBe('[REDACTED]');
    expect(out).not.toContain('SECRETTAIL');
    expect(out).not.toContain('MORESECRET');
  });

  it('redacts bearer tokens regardless of scheme casing', () => {
    // HTTP auth schemes are case-insensitive (RFC 7235 §2.1).
    for (const scheme of ['Bearer', 'bearer', 'BEARER', 'BeArEr']) {
      const out = redactSecrets(`authorization: ${scheme} abcdefghijklmnopqrst`);
      expect(out, scheme).toBe('authorization: [REDACTED]');
    }
  });

  it('redacts npm tokens that contain dashes', () => {
    // npm also issues UUID-shaped tokens. Synthetic, never valid.
    const out = redactSecrets('npm_0123456789abcdef-0123-4567-89ab-cdef01234567');
    expect(out).toBe('[REDACTED]');
  });

  it('redacts Gemini and Groq keys', () => {
    // Synthetic, correctly-shaped, never valid.
    const input = [
      'AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBc',
      'gsk_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH',
    ].join(' ');
    const out = redactSecrets(input);
    expect(out).not.toMatch(/AIzaSy[A-Za-z0-9_-]{10,}/);
    expect(out).not.toMatch(/gsk_[A-Za-z0-9]{10,}/);
    expect(out).toBe('[REDACTED] [REDACTED]');
  });

  it('redacts a Google key with a prefix other than AIzaSy — regression', () => {
    // AIzaSy is the common fifth/sixth pair but not the only one Google
    // issues; the pattern must match on AIza alone.
    const out = redactSecrets('AIzaBcD1234567890abcdefghijklmnopqrstu');
    expect(out).toBe('[REDACTED]');
  });

  it('redacts an sk- key glued to the word before it', () => {
    expect(redactSecrets('copperhead vsk-test1234567890abcdef')).toBe('copperhead v[REDACTED]');
    expect(redactSecrets('key:xsk-proj-AbCdEf0123456789xyz')).toBe('key:x[REDACTED]');
  });

  it('leaves ordinary prose alone', () => {
    // The patterns are deliberately broad, but not so broad that a run summary
    // loses readable text.
    for (const text of [
      'the bearer of this note',
      'Bearer token missing',
      'a npm_ package name',
      'see the github_pat docs',
      'a gsk_ prefixed identifier',
      'an AIza-prefixed placeholder',
      'non-solder-mask-defined (NSMD) pads',
      'a risk-free disk-full task-P',
    ]) {
      expect(redactSecrets(text), text).toBe(text);
    }
  });

  it('transcript and summary are redacted at write time', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const t = new Transcript(dir);
    await t.init();
    await t.event('test', { secret: 'sk-abc123DEF456ghi789jkl012' });
    const summaryPath = await t.writeSummary({
      request: 'uses sk-abc123DEF456ghi789jkl012',
      changeId: null,
      plan: null,
      filesTouched: [],
      ercResult: null,
      drcResult: null,
      decisions: [],
      tokensIn: 0,
      tokensOut: 0,
      outcome: 'success',
      openObligations: null,
    });
    const jsonl = await readFile(t.jsonlPath, 'utf8');
    const summary = await readFile(summaryPath, 'utf8');
    expect(jsonl).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
    expect(summary).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
  });

  it('recreates its audit directory when rollback removed it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const t = new Transcript(dir);
    await t.init();
    await rm(t.dir, { recursive: true, force: true });

    await t.event('run-failed', { reason: 'repair budget exhausted' });
    const summaryPath = await t.writeSummary({
      request: 'test rollback recovery',
      changeId: null,
      plan: null,
      filesTouched: [],
      ercResult: null,
      drcResult: null,
      decisions: [],
      tokensIn: 0,
      tokensOut: 0,
      outcome: 'failure',
      openObligations: null,
    });

    expect(await readFile(t.jsonlPath, 'utf8')).toContain('run-failed');
    expect(await readFile(summaryPath, 'utf8')).toContain('# Run summary');
  });
});

describe('file tools', () => {
  it('edit_file keeps the line break when a copied CRLF line is replaced without its CR', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'BOM.md');
    const src = '| Refdes | Value |\r\n|---|---|\r\n| R1 | 10k |\r\n| R2 | 1k |\r\n';
    await writeFile(file, src, 'utf8');
    const line = (await toolReadFile(dir, 'BOM.md', 3, 3)).replace(/^\d+: /, '');
    expect(line).toBe('| R1 | 10k |');

    await toolEditFile(dir, 'BOM.md', line, '| R1 | 4.7k |');
    expect(await readFile(file, 'utf8')).toBe(src.replace('10k', '4.7k'));

    await writeFile(file, src, 'utf8');
    await toolEditFile(dir, 'BOM.md', '| R1 | 10k |\r\n| R2 | 1k |\r', '| R1 | 4.7k |\n| R2 | 1k |');
    expect(await readFile(file, 'utf8')).toBe(src.replace('10k', '4.7k'));
  });

  it('edit_file keeps CRLF when an exact anchor ends on the CR of a CRLF pair', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.kicad_pcb');
    const src = '(kicad_pcb\r\n\t\t(property "Reference" "R1"\r\n\t\t\t(at 0 -1.43 0)\r\n\t\t)\r\n)\r\n';

    await writeFile(file, src, 'utf8');
    const excerpt = (await toolReadFile(dir, 'f.kicad_pcb', 2, 3))
      .split('\n')
      .map((l) => l.replace(/^\d+: /, ''))
      .join('\n');
    expect(excerpt).toBe('\t\t(property "Reference" "R1"\n\t\t\t(at 0 -1.43 0)');

    await toolEditFile(dir, 'f.kicad_pcb', excerpt, excerpt.replace('-1.43', '-2.00'));
    expect(await readFile(file, 'utf8')).toBe(src.replace('-1.43', '-2.00'));

    await writeFile(file, src, 'utf8');
    await toolEditFile(dir, 'f.kicad_pcb', '\t\t\t(at 0 -1.43 0)\r', '\t\t\t(at 0 -1.43 0)\r\n\t\t\t(layer "F.SilkS")\r');
    expect(await readFile(file, 'utf8')).toBe(src.replace('(at 0 -1.43 0)\r\n', '(at 0 -1.43 0)\r\n\t\t\t(layer "F.SilkS")\r\n'));
  });

  it('read_file and search handle CR-only line endings', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'cr-only.txt');
    await writeFile(file, 'x\rneedle\rz\r', 'utf8');

    expect(await toolReadFile(dir, 'cr-only.txt', 2, 2)).toBe('2: needle');
    expect(await toolSearch(dir, 'needle')).toEqual([
      { file: 'cr-only.txt', line: 2, text: 'needle' },
    ]);
  });

  it('edit_file judges uniqueness after line-ending normalization', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.kicad_pcb');
    const src = '(kicad_pcb\r\n\t(footprint "R_0603"\r\n\t\t(property "Reference" "R1")\r\n\t\t(pad "2" smd rect\r\n\t\t\t(net 2 "GND")\r\n\t\t)\r\n\t)\r\n'
      + '\t(footprint "R_0603"\n\t\t(property "Reference" "R2")\n\t\t(pad "2" smd rect\n\t\t\t(net 2 "GND")\n\t\t)\n\t)\n)\r\n';
    await writeFile(file, src, 'utf8');
    await expect(toolEditFile(dir, 'f.kicad_pcb', '\t\t(pad "2" smd rect\n\t\t\t(net 2 "GND")', '\t\t(pad "2" smd rect\n\t\t\t(net 3 "VBUS")'))
      .rejects.toThrow(/matched 2 times/);
    expect(await readFile(file, 'utf8')).toBe(src);
  });

  it('edit_file still reports an ambiguous anchor when one occurrence sits inside a CRLF pair', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.kicad_sch');
    const src = '(kicad_sch\r\n\t(wire)\r\n\t(junction)\n\t(wire)\n\t(junction)\n)\n';
    await writeFile(file, src, 'utf8');
    await expect(toolEditFile(dir, 'f.kicad_sch', '\n\t(junction)', '\n\t(junction (at 1 1))'))
      .rejects.toThrow(/matched 2 times/);

    const crMix = '\t(wire)\r\n\t(x)\r\t(wire)\r\t(y)\r\n';
    await writeFile(file, crMix, 'utf8');
    await expect(toolEditFile(dir, 'f.kicad_sch', '\t(wire)\r', '\t(wire (uuid 1))\r'))
      .rejects.toThrow(/matched 2 times/);
    expect(await readFile(file, 'utf8')).toBe(crMix);
  });

  it('edit_file reports oversized anchors concisely when regex limits are reached', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    const oldString = Array.from({ length: 20_000 }, (_, i) => `line-${i}`).join('\n');
    await writeFile(file, oldString, 'utf8');

    try {
      await toolEditFile(dir, 'f.txt', oldString, 'replacement', true);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(/anchor too long/);
      expect(message.length).toBeLessThan(200);
      return;
    }

    expect(await readFile(file, 'utf8')).toBe('replacement');
  });

  it('edit_file falls back to LF when the file has no line breaks', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'foo', 'utf8');

    await toolEditFile(dir, 'f.txt', 'foo', 'foo\nbar');

    expect(await readFile(file, 'utf8')).toBe('foo\nbar');
  });

  it('write_file refuses KiCad files and overwrites', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    await expect(toolWriteFile(dir, 'x.kicad_sch', 'nope')).rejects.toThrow(/refuses KiCad/);
    await toolWriteFile(dir, 'a.md', 'hello');
    await expect(toolWriteFile(dir, 'a.md', 'again')).rejects.toThrow(/overwrite/);
  });

  it('edit_file requires a unique anchor with actionable errors', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    await writeFile(path.join(dir, 'f.txt'), 'aaa\nbbb\naaa\n');
    await expect(toolEditFile(dir, 'f.txt', 'zzz', 'x')).rejects.toThrow(/not found/);
    await expect(toolEditFile(dir, 'f.txt', 'aaa', 'x')).rejects.toThrow(/matched 2 times/);
    await toolEditFile(dir, 'f.txt', 'bbb', 'ccc');
    expect(await readFile(path.join(dir, 'f.txt'), 'utf8')).toBe('aaa\nccc\naaa\n');
  });

  it('edit_file rejects an empty anchor without changing the file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'abc', 'utf8');

    await expect(toolEditFile(dir, 'f.txt', '', 'X', true)).rejects.toThrow('edit_file: old_string must not be empty');
    expect(await readFile(file, 'utf8')).toBe('abc');
  });

  it('edit_file matches LF multi-line anchors in CRLF files and preserves CRLF', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'before\r\n  first\r\n  second\r\nafter\r\n');
    await toolEditFile(dir, 'f.txt', '  first\n  second', '  changed\n  line');
    expect(await readFile(file, 'utf8')).toBe('before\r\n  changed\r\n  line\r\nafter\r\n');

    await writeFile(file, 'n1\r\nn1\r\n');
    await toolEditFile(dir, 'f.txt', 'n1', 'n1\nadded', true);
    expect(await readFile(file, 'utf8')).toBe('n1\r\nadded\r\nn1\r\nadded\r\n');

    await writeFile(file, 'hdr\r\n(a\n  b)\n');
    await toolEditFile(dir, 'f.txt', '(a\n  b)', '(a\n  c)');
    expect(await readFile(file, 'utf8')).toBe('hdr\r\n(a\n  c)\n');

    await writeFile(path.join(dir, 'cr.txt'), 'x\ry\rz\r', 'utf8');
    await toolEditFile(dir, 'cr.txt', 'x\ny', 'a\nb');
    expect(await readFile(path.join(dir, 'cr.txt'), 'utf8')).toBe('a\rb\rz\r');

    await writeFile(path.join(dir, 'mixed-one.txt'), 'hdr\r\nfoo\nbar\n', 'utf8');
    await toolEditFile(dir, 'mixed-one.txt', 'foo', 'foo\nadded');
    expect(await readFile(path.join(dir, 'mixed-one.txt'), 'utf8')).toBe('hdr\r\nfoo\nadded\nbar\n');

    await writeFile(path.join(dir, 'mixed-all.txt'), 'x\r\ny\r\n---\nx\ny\n', 'utf8');
    await toolEditFile(dir, 'mixed-all.txt', 'x\ny', 'a\nb', true);
    expect(await readFile(path.join(dir, 'mixed-all.txt'), 'utf8')).toBe('a\r\nb\r\n---\na\nb\n');
  });

  it('edit_file does not match a missing blank line across CRLF pairs', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'a\r\nb\r\n', 'utf8');

    await expect(toolEditFile(dir, 'f.txt', 'a\n\nb', 'Z')).rejects.toThrow(/anchor not found/);
    expect(await readFile(file, 'utf8')).toBe('a\r\nb\r\n');
  });

  it('edit_file matches blank-line anchors across CRLF and lone-CR breaks', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const cases = [
      { name: 'crlf', source: 'a\r\n\r\nb\r\n', expected: 'Z\r\n' },
      { name: 'cr-only', source: 'a\r\rb', expected: 'Z' },
      { name: 'mixed-lf', source: 'a\r\n\nb', expected: 'Z' },
      { name: 'mixed-cr', source: 'a\r\n\rb', expected: 'Z' },
    ];

    for (const { name, source, expected } of cases) {
      const file = path.join(dir, `${name}.txt`);
      await writeFile(file, source, 'utf8');
      await toolEditFile(dir, `${name}.txt`, 'a\n\nb', 'Z');
      expect(await readFile(file, 'utf8'), name).toBe(expected);
    }
  });

  it('edit_file preserves CRLF when a normalized anchor starts with a break', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'x\r\nbar\r\n', 'utf8');

    await toolEditFile(dir, 'f.txt', '\nbar', '\nbar\nnew');

    expect(await readFile(file, 'utf8')).toBe('x\r\nbar\r\nnew\r\n');
  });

  it('edit_file uses the preceding break for a match on the unterminated last line', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'a\r\nfoo', 'utf8');

    await toolEditFile(dir, 'f.txt', 'foo', 'foo\nadded');

    expect(await readFile(file, 'utf8')).toBe('a\r\nfoo\r\nadded');
  });

  it('edit_file rejects ambiguous normalized anchors without changing the file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    const contents = 'a\r\nb\r\na\r\nb\r\n';
    await writeFile(file, contents, 'utf8');

    await expect(toolEditFile(dir, 'f.txt', 'a\nb', 'Z')).rejects.toThrow(/matched 2 times/);
    expect(await readFile(file, 'utf8')).toBe(contents);
  });

  it('edit_file replace_all handles a CRLF anchor ending in a line break once', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, '  (in_bom yes)\r\n  (on_board yes)\r\n', 'utf8');

    const result = await toolEditFile(
      dir,
      'f.txt',
      '  (in_bom yes)\n',
      '  (in_bom yes)\n  (dnp no)\n',
      true,
    );

    expect(result).toBe('edited f.txt (1 occurrence(s) replaced)');
    expect(await readFile(file, 'utf8')).toBe('  (in_bom yes)\r\n  (dnp no)\r\n  (on_board yes)\r\n');
  });

  it('edit_file finds a multi-line anchor after an earlier unmatched first line', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'a\r\nX\r\na\r\nb\r\n', 'utf8');

    await toolEditFile(dir, 'f.txt', 'a\nb', 'c\nd');

    expect(await readFile(file, 'utf8')).toBe('a\r\nX\r\nc\r\nd\r\n');
  });

  it('edit_file finds a schematic anchor after an earlier unmatched close line', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.kicad_sch');
    const anchor = '      )\n    )\n    (symbol (lib_id "Device:C")';
    await writeFile(file, '      )\r\n  (earlier symbol)\r\n      )\r\n    )\r\n    (symbol (lib_id "Device:C")\r\n', 'utf8');

    await toolEditFile(dir, 'f.kicad_sch', anchor, anchor.replace('Device:C', 'Device:R'));

    expect(await readFile(file, 'utf8')).toBe('      )\r\n  (earlier symbol)\r\n      )\r\n    )\r\n    (symbol (lib_id "Device:R")\r\n');
  });

  it('edit_file replace_all rejects a missing one-line anchor without writing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const file = path.join(dir, 'f.txt');
    await writeFile(file, 'present\r\n', 'utf8');

    await expect(toolEditFile(dir, 'f.txt', 'missing', 'replacement', true)).rejects.toThrow(
      'edit_file: anchor not found in f.txt; re-read the file and use an exact excerpt',
    );
    expect(await readFile(file, 'utf8')).toBe('present\r\n');
  });

  it('edit_file one-line anchors learn the following break at each match', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const midLineFile = path.join(dir, 'mid-line.txt');
    await writeFile(midLineFile, '(a "R1" b)\r\nnext\r\n', 'utf8');

    await toolEditFile(dir, 'mid-line.txt', '"R1"', '"R1"\n"R2"');

    expect(await readFile(midLineFile, 'utf8')).toBe('(a "R1"\r\n"R2" b)\r\nnext\r\n');

    const mixedFile = path.join(dir, 'mixed.txt');
    await writeFile(mixedFile, 'hdr\r\nfoo\nbar\n', 'utf8');

    await toolEditFile(dir, 'mixed.txt', 'foo', 'foo\nadded', true);

    expect(await readFile(mixedFile, 'utf8')).toBe('hdr\r\nfoo\nadded\nbar\n');
  });

  it('edit_file replace_all learns the right break for several matches on one line', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    const a = path.join(dir, 'a.txt');
    await writeFile(a, '(a "R1" "R1" b)\r\nnext\r\n', 'utf8');
    await toolEditFile(dir, 'a.txt', '"R1"', '"R1"\n"R2"', true);
    expect(await readFile(a, 'utf8')).toBe('(a "R1"\r\n"R2" "R1"\r\n"R2" b)\r\nnext\r\n');

    const b = path.join(dir, 'b.txt');
    await writeFile(b, 'hdr\r\nfoo foo', 'utf8');
    await toolEditFile(dir, 'b.txt', 'foo', 'foo\nx', true);
    expect(await readFile(b, 'utf8')).toBe('hdr\r\nfoo\r\nx foo\r\nx');
  });

  it('search finds regex matches with glob filtering', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    await writeFile(path.join(dir, 'a.md'), 'KEY_DAH here');
    await writeFile(path.join(dir, 'b.txt'), 'KEY_DAH there');
    const all = await toolSearch(dir, 'KEY_DAH');
    expect(all).toHaveLength(2);
    const mdOnly = await toolSearch(dir, 'KEY_DAH', '**/*.md');
    expect(mdOnly).toHaveLength(1);
    expect(mdOnly[0]!.file).toBe('a.md');
  });

  it('search does not read through a symlink that leaves the repo', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'ch-search-esc-'));
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    await mkdir(path.join(repo, 'sub'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(repo, 'b.txt'), 'needle two\n', 'utf8');
    await writeFile(path.join(repo, 'sub', 'a.txt'), 'needle here\n', 'utf8');
    await writeFile(path.join(outside, 'leak.txt'), 'needle SECRET outside\n', 'utf8');
    await symlink(outside, path.join(repo, 'link'));

    const matches = await toolSearch(repo, 'needle');

    // The escaping match used to come back as "link/leak.txt", which reads as a
    // repo-relative path and hides that the content was outside the sandbox.
    expect(matches.map((m) => m.file).sort()).toEqual(['b.txt', path.join('sub', 'a.txt')]);
    expect(matches.some((m) => m.text.includes('SECRET'))).toBe(false);
  });

  it('search survives a symlink loop instead of dying with ELOOP', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'ch-search-loop-'));
    const repo = path.join(base, 'repo');
    await mkdir(path.join(repo, 'sub'), { recursive: true });
    await writeFile(path.join(repo, 'sub', 'a.txt'), 'needle here\n', 'utf8');
    await symlink(repo, path.join(repo, 'sub', 'loop'));

    // Previously this walked loop/sub/loop/sub/... until the OS threw, taking
    // the search tool down for the rest of the run.
    const matches = await toolSearch(repo, 'needle');

    expect(matches).toHaveLength(1);
    expect(matches[0]!.file).toBe(path.join('sub', 'a.txt'));
  });

  it('search does not report a file twice through a link back to the repo root', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'ch-search-dup-'));
    const repo = path.join(base, 'repo');
    await mkdir(path.join(repo, 'sub'), { recursive: true });
    // A match at the ROOT is what exposes this: the loop test above only has a
    // file under sub/, so re-walking the root produced nothing to duplicate.
    await writeFile(path.join(repo, 'a.txt'), 'needle A\n', 'utf8');
    await writeFile(path.join(repo, 'sub', 'b.txt'), 'needle B\n', 'utf8');
    await symlink(repo, path.join(repo, 'sub', 'back'));

    const matches = await toolSearch(repo, 'needle');

    // Without seeding seenDirs with the root, this returns a third match at
    // sub/back/a.txt — the same file reported under the link's path.
    expect(matches.map((m) => m.file).sort()).toEqual(['a.txt', path.join('sub', 'b.txt')]);
  });

  it('search still follows a symlink that stays inside the repo', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'ch-search-in-'));
    const repo = path.join(base, 'repo');
    await mkdir(path.join(repo, 'real'), { recursive: true });
    await writeFile(path.join(repo, 'real', 'lib.txt'), 'needle inside\n', 'utf8');
    // A symlinked *file*, not a directory: a directory alias is subject to
    // readdir ordering, so only a file link pins "the link was followed"
    // deterministically.
    await symlink(path.join(repo, 'real', 'lib.txt'), path.join(repo, 'alias.txt'));

    const matches = await toolSearch(repo, 'needle');

    // Symlinked library paths are a normal KiCad layout: the file is reachable
    // by both names, and neither traversal is an escape. Asserting the exact
    // set is what makes this a guard rail — refusing to follow the link drops
    // alias.txt and fails here.
    expect(matches.map((m) => m.file).sort()).toEqual(['alias.txt', path.join('real', 'lib.txt')]);
  });

  it('search reports a directory reachable by both its real name and an alias', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'ch-search-alias-'));
    const repo = path.join(base, 'repo');
    await mkdir(path.join(repo, 'zreal'), { recursive: true });
    await writeFile(path.join(repo, 'zreal', 'lib.txt'), 'needle inside\n', 'utf8');
    // Sorts before 'zreal', so readdir yields the alias first: with walk-global
    // loop detection the real directory is pruned and a path-anchored glob
    // finds nothing.
    await symlink(path.join(repo, 'zreal'), path.join(repo, 'aalias'));

    expect((await toolSearch(repo, 'needle')).map((m) => m.file).sort()).toEqual([
      path.join('aalias', 'lib.txt'),
      path.join('zreal', 'lib.txt'),
    ]);
    expect((await toolSearch(repo, 'needle', 'zreal/**')).map((m) => m.file)).toEqual([
      path.join('zreal', 'lib.txt'),
    ]);
  });

  it('search steps over a dangling symlink instead of failing the walk', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ch-search-dangle-'));
    await writeFile(path.join(repo, 'a.txt'), 'needle A\n', 'utf8');
    await symlink(path.join(repo, 'gone'), path.join(repo, 'dangle'));

    // A broken link is an ordinary thing to find in a checkout. The arm that
    // actually saves the walk is realpath's in insideRoot: it fails first and
    // drops the entry, so stat is never reached with a dangling target.
    expect((await toolSearch(repo, 'needle')).map((m) => m.file)).toEqual(['a.txt']);
  });

  it('isKicadFile covers the design formats', () => {
    expect(isKicadFile('a/b.kicad_sch')).toBe(true);
    expect(isKicadFile('a/b.kicad_pcb')).toBe(true);
    expect(isKicadFile('a/b.md')).toBe(false);
  });
});

describe('retry', () => {
  it('backs off on 429 then succeeds', async () => {
    let calls = 0;
    const res = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw Object.assign(new Error('rate'), { status: 429 });
        return 'ok';
      },
      { sleep: async () => {} },
    );
    expect(res).toBe('ok');
    expect(calls).toBe(3);
  });

  it('waits at least the retry-after a 429 carries, capped, and backs off without one (AC-3.25)', async () => {
    const limited = (headers?: unknown) => Object.assign(new Error('rate'), { status: 429, headers });
    const errors = [
      limited(new Headers({ 'retry-after': '20' })),
      limited({ 'Retry-After-Ms': '1500' }),
      limited({ 'retry-after': '600' }),
      limited(),
    ];
    const waits: number[] = [];
    const logged: number[] = [];
    let calls = 0;
    const res = await withRetry(
      async () => {
        const err = errors[calls++];
        if (err) throw err;
        return 'ok';
      },
      { retries: 4, sleep: async (ms) => void waits.push(ms), onRetry: (_a, _e, ms) => void logged.push(ms) },
    );
    expect(res).toBe('ok');
    // 20 s asked; 1.5 s asked but the 2 s backoff is longer; 600 s capped; none asked → 8 s backoff.
    expect(waits).toEqual([20_000, 2_000, MAX_RETRY_AFTER_MS, 8_000]);
    expect(logged).toEqual(waits);
  });

  it('reads retry-after-ms, retry-after seconds and an HTTP date; anything else is no hint', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    expect(retryAfterMs({ headers: new Headers({ 'retry-after-ms': '250', 'retry-after': '9' }) }, now)).toBe(250);
    expect(retryAfterMs({ headers: { 'retry-after': ['3'] } }, now)).toBe(3000);
    expect(retryAfterMs({ headers: { 'retry-after': 'Tue, 01 Dec 2026 12:00:30 GMT' } }, now)).toBe(30_000);
    expect(retryAfterMs({ headers: { 'retry-after': 'Tue, 01 Dec 2026 11:00:00 GMT' } }, now)).toBe(0);
    expect(retryAfterMs({ headers: { 'retry-after': 'soon', 'retry-after-ms': '' } }, now)).toBeNull();
    expect(retryAfterMs({ headers: {} }, now)).toBeNull();
    expect(retryAfterMs(new Error('no response'), now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });

  it('does not retry non-429 errors', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Error('boom');
        },
        { sleep: async () => {} },
      ),
    ).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });
});

describe('git guard (AC-3.8, AC-3.6)', () => {
  it('hasCommits distinguishes an unborn HEAD from a committed repo', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ch-'));
    expect(await hasCommits(dir)).toBe(false); // not a repo at all
    await execa('git', ['init', '-q'], { cwd: dir });
    expect(await hasCommits(dir)).toBe(false); // repo, but no commits yet
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      expect(await hasCommits(repo)).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('a rollback gives back untracked work instead of deleting it', async () => {
    // Regression: `git stash create` only ever captures tracked changes, so
    // restore()'s `git clean -fd` used to wipe every file the user had not
    // added yet, with nothing to recover them from. The dirty-tree preflight
    // promises the opposite ("copperhead preserve them via git stash create").
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const tracked = await readFile(sch, 'utf8');
      await writeFile(sch, tracked.replace('KEY_DAH', 'KEY_EDITED'), 'utf8');
      await writeFile(path.join(repo, 'hand-written-notes.md'), 'do not lose me\n', 'utf8');
      await mkdir(path.join(repo, 'docs'), { recursive: true });
      await writeFile(path.join(repo, 'docs', 'new-doc.md'), 'nested and untracked\n', 'utf8');

      // The snapshot is taken with the tree already dirty, exactly as a run
      // started with --allow-dirty does.
      const snap = await snapshot(repo);
      await writeFile(sch, tracked.replace('KEY_DAH', 'KEY_RUINED_BY_THE_AGENT'), 'utf8');
      await writeFile(path.join(repo, 'agent-scratch.txt'), 'created by the failed run\n', 'utf8');

      await restore(repo, snap);

      // The user's uncommitted edit and both untracked files come back...
      expect(await readFile(sch, 'utf8')).toBe(tracked.replace('KEY_DAH', 'KEY_EDITED'));
      expect(await readFile(path.join(repo, 'hand-written-notes.md'), 'utf8')).toBe('do not lose me\n');
      expect(await readFile(path.join(repo, 'docs', 'new-doc.md'), 'utf8')).toBe('nested and untracked\n');
      // ...and the failed run's own scratch file does not.
      expect(existsSync(path.join(repo, 'agent-scratch.txt'))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('a failed untracked restore still rolls back the tracked state', async () => {
    // The untracked replay is best-effort: it runs after `stash apply`, so if
    // it throws, the tracked rollback is already done and must be kept. A
    // corrupt snapshot (tree sha that no longer resolves) is the real-world
    // shape of that failure — an unreachable object pruned before rollback.
    const { repo, cleanup } = await tempFixtureRepo();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const tracked = await readFile(sch, 'utf8');
      await writeFile(sch, tracked.replace('KEY_DAH', 'KEY_EDITED'), 'utf8');
      await writeFile(path.join(repo, 'hand-written-notes.md'), 'do not lose me\n', 'utf8');

      const snap = await snapshot(repo);
      expect(snap.untracked).not.toBeNull();
      await writeFile(sch, tracked.replace('KEY_DAH', 'KEY_RUINED_BY_THE_AGENT'), 'utf8');

      // A tree sha that does not resolve: read-tree fails, restoreUntracked throws.
      await expect(restore(repo, { ...snap, untracked: '0'.repeat(40) })).resolves.toBeUndefined();

      expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(
        expect.stringContaining('could not restore untracked files after rollback'),
      );
      // The tracked rollback survived the failure, up to and including the
      // user's uncommitted edit replayed from the stash object.
      expect(await readFile(sch, 'utf8')).toBe(tracked.replace('KEY_DAH', 'KEY_EDITED'));
      // The untracked file is the part that is genuinely lost: pinned so a
      // future partial replay cannot pass this test by half-restoring.
      expect(existsSync(path.join(repo, 'hand-written-notes.md'))).toBe(false);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  it('refuses the run, naming the file, when an untracked path cannot be read', async () => {
    // Regression: every untracked path went straight into `git update-index`,
    // which aborts the whole batch on the first it cannot open. snapshot() runs
    // before the first turn, so one stray root-owned or mode-000 file refused
    // the run with a bare "fatal: Unable to process path ..." and no hint that
    // copperhead was taking a snapshot.
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, 'tracked-change.txt'), 'x', 'utf8');
      const locked = path.join(repo, 'unreadable.bin');
      await writeFile(locked, 'secret\n', 'utf8');
      await chmod(locked, 0o000);

      await expect(snapshot(repo)).rejects.toThrow(PreflightError);
      await expect(snapshot(repo)).rejects.toThrow(/unreadable\.bin/);
      // The refusal has to be actionable, not just a git error surfaced raw.
      await expect(snapshot(repo)).rejects.toThrow(/--allow-dirty/);

      // Readable again: the snapshot goes through and captures it.
      await chmod(locked, 0o644);
      const snap = await snapshot(repo);
      const tree = await execa('git', ['ls-tree', '-r', '--name-only', snap.untracked!], { cwd: repo });
      expect(tree.stdout.split('\n')).toContain('unreadable.bin');
    } finally {
      await cleanup();
    }
  });

  it('ignores an untracked file that vanishes between listing and snapshot', async () => {
    // The benign half of the same race: a watcher or build step deleting its
    // own temp file must not refuse the run, because a file that no longer
    // exists cannot be lost to the rollback.
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, 'keep-me.txt'), 'keep\n', 'utf8');
      const doomed = path.join(repo, 'vanishes.tmp');
      await writeFile(doomed, 'transient\n', 'utf8');
      // Deleted after git listed it, which is what the race amounts to.
      const listed = await execa('git', ['ls-files', '--others', '--exclude-standard'], { cwd: repo });
      expect(listed.stdout.split('\n')).toContain('vanishes.tmp');
      await rm(doomed, { force: true });

      const snap = await snapshot(repo);
      const tree = await execa('git', ['ls-tree', '-r', '--name-only', snap.untracked!], { cwd: repo });
      expect(tree.stdout.split('\n')).toContain('keep-me.txt');
      expect(tree.stdout).not.toContain('vanishes.tmp');
    } finally {
      await cleanup();
    }
  });

  it('does not resurrect gitignored files, which the rollback never deletes', async () => {
    // Symmetry check: `ls-files --exclude-standard` skips ignored paths and
    // plain `clean -fd` (no -x) leaves them alone, so neither side touches
    // them and .env cannot be swept into a snapshot object.
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await writeFile(path.join(repo, '.env'), 'OPENAI_API_KEY=sk-should-never-be-captured\n', 'utf8');
      await writeFile(path.join(repo, 'tracked-change.txt'), 'x', 'utf8');
      const snap = await snapshot(repo);
      expect(snap.untracked).not.toBeNull();

      await restore(repo, snap);

      // Untouched on disk, and absent from the captured tree.
      expect(await readFile(path.join(repo, '.env'), 'utf8')).toContain('sk-should-never-be-captured');
      const tree = await execa('git', ['ls-tree', '-r', '--name-only', snap.untracked!], { cwd: repo });
      expect(tree.stdout.split('\n')).toContain('tracked-change.txt');
      expect(tree.stdout).not.toContain('.env');
    } finally {
      await cleanup();
    }
  });

  it('snapshot and restore leave the tree byte-identical', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      expect(await isDirty(repo)).toBe(false);
      const snap = await snapshot(repo);
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const before = await readFile(sch, 'utf8');
      await writeFile(sch, before.replace('KEY_DAH', 'KEY_RUINED'), 'utf8');
      await writeFile(path.join(repo, 'junk.txt'), 'junk', 'utf8');
      expect(await isDirty(repo)).toBe(true);
      await restore(repo, snap);
      expect(await isDirty(repo)).toBe(false);
      expect(await readFile(sch, 'utf8')).toBe(before);
    } finally {
      await cleanup();
    }
  });

  it('preserves a staged in-flight audit trail during rollback', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const snap = await snapshot(repo);
      const runFile = path.join(repo, '.copperhead', 'runs', 'in-flight', 'transcript.jsonl');
      await mkdir(path.dirname(runFile), { recursive: true });
      await writeFile(runFile, '{"type":"run-start"}\n', 'utf8');
      await execa('git', ['add', '-f', '.copperhead/runs/in-flight/transcript.jsonl'], { cwd: repo });

      await restore(repo, snap);

      expect(await readFile(runFile, 'utf8')).toBe('{"type":"run-start"}\n');
    } finally {
      await cleanup();
    }
  });

  it('preserves the audit trail even when rollback fails', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const snap = await snapshot(repo);
      const runFile = path.join(repo, '.copperhead', 'runs', 'in-flight', 'transcript.jsonl');
      await mkdir(path.dirname(runFile), { recursive: true });
      await writeFile(runFile, '{"type":"run-start"}\n', 'utf8');
      await execa('git', ['add', '-f', '.copperhead/runs/in-flight/transcript.jsonl'], { cwd: repo });

      await expect(restore(repo, { ...snap, stash: 'not-a-stash' })).rejects.toThrow();

      expect(await readFile(runFile, 'utf8')).toBe('{"type":"run-start"}\n');
    } finally {
      await cleanup();
    }
  });

  it('still rolls back when temporary audit backup storage is unavailable', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    const originalTmpDir = process.env.TMPDIR;
    try {
      const snap = await snapshot(repo);
      const sch = path.join(repo, 'hardware', 'open-key.kicad_sch');
      const before = await readFile(sch, 'utf8');
      await writeFile(sch, before.replace('KEY_DAH', 'KEY_RUINED'), 'utf8');
      process.env.TMPDIR = path.join(repo, 'missing-temp-directory');

      await expect(restore(repo, snap)).resolves.toBeUndefined();

      expect(await readFile(sch, 'utf8')).toBe(before);
    } finally {
      process.env.TMPDIR = originalTmpDir;
      await cleanup();
    }
  });
});
