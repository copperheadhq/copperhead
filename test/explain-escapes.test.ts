import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { explainQuery, formatExplain } from '../src/commands/explain.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

const HAS_KICAD = await execa('kicad-cli', ['--version'], { reject: false }).then(
  (r) => r.exitCode === 0,
  () => false,
);

/** The open-key fixture with its two KEY_DAH labels (U1 pin 5 and R2 pin 1) stored as `stored`. */
async function repoWithKeyNet(stored: string, configure = true) {
  const fx = await tempFixtureRepo();
  const sch = path.join(fx.repo, 'hardware', 'open-key.kicad_sch');
  const text = await readFile(sch, 'utf8');
  await writeFile(sch, text.replaceAll('(global_label "KEY_DAH"', `(global_label "${stored}"`), 'utf8');
  if (configure) {
    await mkdir(path.join(fx.repo, '.copperhead'), { recursive: true });
    await writeFile(
      path.join(fx.repo, '.copperhead', 'config.json'),
      JSON.stringify({ schematic: 'hardware/open-key.kicad_sch', docs: 'docs/' }),
      'utf8',
    );
  }
  return { ...fx, sch };
}

describe('explain shows a net stored with {slash} as KiCad names it', () => {
  it('names the net KEY/DAH and lists its pins, for either spelling of the query', async () => {
    const { repo, cleanup } = await repoWithKeyNet('KEY{slash}DAH');
    try {
      for (const query of ['KEY/DAH', 'KEY{slash}DAH', 'key/dah']) {
        const res = await explainQuery(repo, query);
        expect(res.ok, query).toBe(true);
        if (!res.ok || res.hit.kind !== 'net') throw new Error(`${query}: expected a net hit`);
        expect(res.hit.name).toBe('KEY/DAH');
        expect(res.hit.query).toBe(query);
        expect(res.hit.pins.map((p) => `${p.ref}.${p.number}`).sort()).toEqual(['R2.1', 'U1.5']);
      }
    } finally {
      await cleanup();
    }
  });

  it('shows the same name on a pin and on a part, and nowhere shows the escape', async () => {
    const { repo, cleanup } = await repoWithKeyNet('KEY{slash}DAH');
    try {
      const pin = await explainQuery(repo, 'U1.GPIO14');
      expect(pin.ok).toBe(true);
      if (!pin.ok || pin.hit.kind !== 'pin') throw new Error('expected a pin hit');
      expect(pin.hit.net).toBe('KEY/DAH');

      const part = await explainQuery(repo, 'U1');
      expect(part.ok).toBe(true);
      if (!part.ok || part.hit.kind !== 'part') throw new Error('expected a part hit');
      expect(part.hit.pins.find((p) => p.name === 'GPIO14')?.net).toBe('KEY/DAH');

      for (const res of [pin, part, await explainQuery(repo, 'KEY/DAH')]) {
        expect(formatExplain(res)).toContain('KEY/DAH');
        expect(formatExplain(res)).not.toContain('{slash}');
        expect(JSON.stringify(res)).not.toContain('{slash}');
      }
    } finally {
      await cleanup();
    }
  });

  it('still finds a net by its stored spelling in another letter case', async () => {
    const { repo, cleanup } = await repoWithKeyNet('KEY{slash}DAH');
    try {
      for (const query of ['KEY{SLASH}DAH', 'key{Slash}dah']) {
        const res = await explainQuery(repo, query);
        expect(res.ok, query).toBe(true);
        if (!res.ok || res.hit.kind !== 'net') throw new Error(`${query}: expected a net hit`);
        expect(res.hit.name).toBe('KEY/DAH');
        expect(res.hit.query).toBe(query);
      }
    } finally {
      await cleanup();
    }
  });

  it('finds a name that decodes to a leading space by its stored spelling', async () => {
    const { repo, cleanup } = await repoWithKeyNet('{space}KEY');
    try {
      const res = await explainQuery(repo, '{space}KEY');
      expect(res.ok).toBe(true);
      if (!res.ok || res.hit.kind !== 'net') throw new Error('expected a net hit');
      expect(res.hit.name).toBe(' KEY');
      expect(res.hit.pins.map((p) => `${p.ref}.${p.number}`).sort()).toEqual(['R2.1', 'U1.5']);
    } finally {
      await cleanup();
    }
  });

  it('suggests the KiCad name for a near miss, however the query is spelled', async () => {
    const { repo, cleanup } = await repoWithKeyNet('KEY{slash}DAH');
    try {
      for (const query of ['KEY/DA', 'KEY{slash}DA']) {
        const miss = await explainQuery(repo, query);
        expect(miss.ok, query).toBe(false);
        if (miss.ok) continue;
        expect(miss.suggestions, query).toContain('KEY/DAH');
      }
    } finally {
      await cleanup();
    }
  });

  it('leaves a net with no escape as it was', async () => {
    const { repo, cleanup } = await repoWithKeyNet('KEY_DAH');
    try {
      const res = await explainQuery(repo, 'KEY_DAH');
      expect(res.ok).toBe(true);
      if (!res.ok || res.hit.kind !== 'net') throw new Error('expected a net hit');
      expect(res.hit.name).toBe('KEY_DAH');
    } finally {
      await cleanup();
    }
  });
});

describe('explain with the docs that init wrote for a net stored with {slash}', () => {
  it('finds the PINOUT.md row and the mention of the net under its KiCad name', async () => {
    const { repo, cleanup } = await repoWithKeyNet('KEY{slash}DAH', false);
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const res = await explainQuery(repo, 'KEY/DAH');
      expect(res.ok).toBe(true);
      if (!res.ok || res.hit.kind !== 'net') throw new Error('expected a net hit');
      expect(res.hit.name).toBe('KEY/DAH');
      expect(res.hit.pinout.map((r) => `${r.ref}.${r.pin}`)).toContain('U1.5');
      expect(res.hit.mentions.some((m) => m.file === 'PINOUT.md')).toBe(true);
    } finally {
      await cleanup();
    }
  }, 60_000);
});

describe('explain leaves a pin name as the symbol stores it', () => {
  it('does not decode the name of a pin, which KiCad does not decode either', async () => {
    const { repo, cleanup, sch } = await repoWithKeyNet('KEY_DAH');
    try {
      const text = await readFile(sch, 'utf8');
      expect(text).toContain('(name "GPIO14"');
      await writeFile(sch, text.replaceAll('(name "GPIO14"', '(name "G{slash}14"'), 'utf8');
      const res = await explainQuery(repo, 'U1.G{slash}14');
      expect(res.ok).toBe(true);
      if (!res.ok || res.hit.kind !== 'pin') throw new Error('expected a pin hit');
      expect(res.hit.name).toBe('G{slash}14');
      expect(res.hit.net).toBe('KEY_DAH');
    } finally {
      await cleanup();
    }
  });
});

/**
 * The nets of the XML netlist that kicad-cli writes, with the pins on each. The XML format shows a name the way
 * KiCad shows it; the default s-expression format keeps the escapes as they are stored in the file.
 */
async function kicadNets(sch: string): Promise<Map<string, string[]>> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-escapes-'));
  try {
    const out = path.join(dir, 'netlist.xml');
    const args = ['sch', 'export', 'netlist', '--format', 'kicadxml', '--output', out, sch];
    const res = await execa('kicad-cli', args, { reject: false });
    if (res.exitCode !== 0) throw new Error(`kicad-cli failed: ${res.stderr || res.stdout}`);
    const xml = await readFile(out, 'utf8');
    const text = (s: string) =>
      s.replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    const nets = new Map<string, string[]>();
    for (const net of xml.matchAll(/<net code="\d+" name="([^"]*)"[^>]*>([\s\S]*?)<\/net>/g)) {
      const pins = [...net[2]!.matchAll(/<node ref="([^"]*)" pin="([^"]*)"/g)].map((n) => `${n[1]}.${n[2]}`);
      nets.set(text(net[1]!), pins.sort());
    }
    return nets;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('explain agrees with kicad-cli on the name of the net', () => {
  it.skipIf(!HAS_KICAD)('every net of the KiCad netlist is found under the name KiCad gave it', async () => {
    const { repo, cleanup, sch } = await repoWithKeyNet('KEY{slash}DAH');
    try {
      const nets = await kicadNets(sch);
      expect(nets.has('KEY/DAH'), [...nets.keys()].join(' ')).toBe(true);
      let checked = 0;
      for (const [name, pins] of nets) {
        if (name.startsWith('unconnected-') || pins.length === 0) continue; // KiCad names the no-connect pins itself
        const res = await explainQuery(repo, name);
        expect(res.ok, name).toBe(true);
        if (!res.ok || res.hit.kind !== 'net') throw new Error(`${name}: expected a net hit`);
        expect(res.hit.name).toBe(name);
        expect(res.hit.pins.map((p) => `${p.ref}.${p.number}`).sort(), name).toEqual(pins);
        checked++;
      }
      expect(checked).toBeGreaterThanOrEqual(4);
    } finally {
      await cleanup();
    }
  }, 120_000);
});
