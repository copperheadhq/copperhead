import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSpliceFormat, dropCopperAddedSince, spliceRoutedCopper } from '../src/routing-engine/splice.js';
import { RouteError } from '../src/routing-engine/errors.js';

/**
 * add-autoroute-stage design D2, AC-24.3 / AC-24.4: only new copper reaches the
 * board, in the board's own syntax. kicad-cli-free: the imported boards are
 * KiCad 10.0.8's own ImportSpecctraSES + SaveBoard output, committed as
 * fixtures (test/fixtures/route/README.md).
 */
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
const read = (f: string): string => readFileSync(path.join(FIX, f), 'utf8');
const placed = read('placed.kicad_pcb');
const prerouted = read('prerouted.kicad_pcb');
const importedRouted = read('imported-routed.kicad_pcb');
const importedPartial = read('imported-partial.kicad_pcb');
const importedPrerouted = read('imported-prerouted.kicad_pcb');

/** Where the splice inserted: the original's text up to its closing paren. */
const head = (t: string): string => t.slice(0, t.lastIndexOf(')'));

describe('spliceRoutedCopper (AC-24.3, AC-24.4)', () => {
  it('adds every routed item and keeps every other byte (AC-24.3)', () => {
    const { text, added } = spliceRoutedCopper(placed, importedRouted);
    expect(added).toEqual({ segments: 24, arcs: 0, vias: 5 });
    // everything before the insert is the original, the version header included
    expect(text.startsWith(head(placed))).toBe(true);
    expect(text.endsWith(')\n')).toBe(true);
    expect(text).toContain('(version 20240108)');
    const insert = text.slice(head(placed).length, -2);
    expect(insert.match(/^\t\(segment$/gm)).toHaveLength(24);
    expect(insert.match(/^\t\(via$/gm)).toHaveLength(5);
  });

  it('writes nets in the KiCad 8 board form: by code, never by name', () => {
    const { text } = spliceRoutedCopper(placed, importedRouted);
    const insert = text.slice(head(placed).length);
    expect(insert).not.toMatch(/\(net "/);
    // VCC is code 4, GND code 2 in placed's net table
    expect(insert).toMatch(/\(width 0\.5\)\n\t\t\(layer "F\.Cu"\)\n\t\t\(net 4\)/);
    expect(insert).toMatch(/\(layers "F\.Cu" "B\.Cu"\)\n\t\t\(net 2\)/);
  });

  it('keeps existing tracks and does not duplicate them (AC-24.4)', () => {
    const { text, added } = spliceRoutedCopper(prerouted, importedPrerouted);
    expect(added).toEqual({ segments: 22, arcs: 0, vias: 5 });
    expect(text.startsWith(head(prerouted))).toBe(true);
    // the hand-routed SIG_IN pair is still there exactly once, as written
    expect(text.split('5e1f0000-0000-4000-8000-000000000001')).toHaveLength(2);
    expect(text.split('(start 111.17 108.96)')).toHaveLength(2);
  });

  it('a partial route adds only what was routed', () => {
    expect(spliceRoutedCopper(placed, importedPartial).added).toEqual({ segments: 18, arcs: 0, vias: 3 });
  });

  it('is deterministic', () => {
    expect(spliceRoutedCopper(placed, importedRouted).text).toBe(spliceRoutedCopper(placed, importedRouted).text);
  });

  it('keeps CRLF line endings', () => {
    const crlf = placed.replace(/\n/g, '\r\n');
    const { text } = spliceRoutedCopper(crlf, importedRouted);
    expect(text.startsWith(head(crlf))).toBe(true);
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('returns the original unchanged when nothing is new', () => {
    const once = spliceRoutedCopper(placed, importedRouted).text;
    expect(spliceRoutedCopper(once, importedRouted)).toEqual({ text: once, added: { segments: 0, arcs: 0, vias: 0 } });
  });

  it('refuses copper on a net the board does not have', () => {
    // the first segment's net (pads come earlier in the file and keep theirs)
    const at = importedRouted.indexOf('\t(segment');
    const bad = importedRouted.slice(0, at) + importedRouted.slice(at).replace(/\(net "[^"]+"\)/, '(net "VBUS")');
    expect(() => spliceRoutedCopper(placed, bad)).toThrow(/net "VBUS".*nothing was spliced/);
  });

  it('refuses when the router moved copper that was fixed', () => {
    const moved = prerouted.replace('(start 111.17 108.96)', '(start 111.17 109.5)');
    expect(() => spliceRoutedCopper(moved, importedPrerouted)).toThrow(RouteError);
    expect(() => spliceRoutedCopper(moved, importedPrerouted)).toThrow(/changed copper that was fixed.*segment on SIG_IN/);
  });

  it('names existing copper KiCad read on another net, as tracks a moved part leaves across a pad do (#590)', () => {
    // the import holds the fixed SIG_IN segment with the same geometry, on VCC
    const renetted = importedPrerouted.replace('(start 111.17 108.96)\n\t\t(end 114.595 108.96)\n\t\t(width 0.25)\n\t\t(layer "F.Cu")\n\t\t(net "SIG_IN")', '(start 111.17 108.96)\n\t\t(end 114.595 108.96)\n\t\t(width 0.25)\n\t\t(layer "F.Cu")\n\t\t(net "VCC")');
    expect(renetted).not.toBe(importedPrerouted);
    expect(() => spliceRoutedCopper(prerouted, renetted)).toThrow(
      /^KiCad gave 1 existing copper item\(s\) another net \(segment on SIG_IN read as VCC\): they touch a pad of that net, as tracks a moved part leaves behind do\. Delete them or move the part back, then route again; nothing was spliced$/,
    );
  });

  it('refuses a blind or micro via rather than writing it as a through via (review #545, finding 11)', () => {
    const at = importedRouted.indexOf('\t(via');
    for (const [form, type] of [['\t(via blind', 'blind'], ['\t(via micro', 'micro']] as const) {
      const odd = importedRouted.slice(0, at) + form + importedRouted.slice(at + '\t(via'.length);
      expect(() => spliceRoutedCopper(placed, odd)).toThrow(new RegExp(`placed a ${type} via, which copperhead does not splice`));
    }
    const typed = importedRouted.slice(0, at) + importedRouted.slice(at).replace('(at 117.4 102)', '(type blind)\n\t\t(at 117.4 102)');
    expect(() => spliceRoutedCopper(placed, typed)).toThrow(/placed a blind via/);
  });

  it('refuses a board older than KiCad 8', () => {
    expect(() => spliceRoutedCopper(placed.replace('(version 20240108)', '(version 20221018)'), importedRouted)).toThrow(/older than KiCad 8/);
  });
});

describe('assertSpliceFormat (what routeBoard asks before it exports anything)', () => {
  const at = (version: number): string => placed.replace('(version 20240108)', `(version ${version})`);
  const message = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as Error).message;
    }
    return '';
  };

  it('refuses a board older than KiCad 8 from its header, as the splice does, with the same message', () => {
    expect(() => assertSpliceFormat(at(20221018))).toThrow(/older than KiCad 8 \(version 20221018\)/);
    expect(() => assertSpliceFormat(at(20231119))).toThrow(/older than KiCad 8/);
    expect(() => assertSpliceFormat('(kicad_pcb (version 4) (host pcbnew 4.0.7)')).toThrow(/older than KiCad 8 \(version 4\)/);
    for (const old of [at(20221018), at(20231119)]) {
      expect(message(() => assertSpliceFormat(old))).toBe(message(() => spliceRoutedCopper(old, importedRouted)));
      expect(message(() => assertSpliceFormat(old))).not.toBe('');
    }
  });

  it('accepts the oldest format the splice writes into, and later ones', () => {
    expect(() => assertSpliceFormat(at(20231120))).not.toThrow();
    expect(() => assertSpliceFormat(placed)).not.toThrow();
    expect(() => assertSpliceFormat(importedRouted)).not.toThrow();
  });

  it('leaves a text that declares no version to the later steps', () => {
    expect(() => assertSpliceFormat('(kicad_pcb)')).not.toThrow();
  });
});

describe('dropCopperAddedSince (#590)', () => {
  it('takes back exactly the copper added since the start, byte for byte', () => {
    const routed = spliceRoutedCopper(prerouted, importedPrerouted).text;
    expect(routed).not.toBe(prerouted);
    const back = dropCopperAddedSince(routed, prerouted);
    expect(back.removed).toBe(spliceRoutedCopper(prerouted, importedPrerouted).added.segments + spliceRoutedCopper(prerouted, importedPrerouted).added.vias);
    expect(back.text).toBe(prerouted);
  });

  it('keeps copper the board had at the start, and changes nothing when nothing was added', () => {
    expect(dropCopperAddedSince(prerouted, prerouted)).toEqual({ text: prerouted, removed: 0 });
    // every track was there at the start: all of it is kept
    const routed = spliceRoutedCopper(prerouted, importedPrerouted).text;
    expect(dropCopperAddedSince(routed, routed)).toEqual({ text: routed, removed: 0 });
  });

  it('keeps CRLF line endings around what it cuts', () => {
    const crlf = (t: string): string => t.replace(/\r?\n/g, '\r\n');
    const routed = spliceRoutedCopper(crlf(placed), importedRouted).text;
    expect(dropCopperAddedSince(routed, crlf(placed)).text).toBe(crlf(placed));
  });
});
