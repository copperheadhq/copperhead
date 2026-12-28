import { describe, it, expect } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { fileURLToPath } from 'node:url';
import { explainQuery, formatExplain, runExplain } from '../src/commands/explain.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const cli = (repo: string, ...args: string[]) =>
  execa('npx', ['tsx', 'src/cli.ts', '--repo', repo, ...args], {
    cwd: ROOT,
    reject: false,
    env: { NO_COLOR: '1' },
  });

describe('explainQuery (schematic lookup)', () => {
  it('explains a refdes with pins, nets, and BOM after init', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const res = await explainQuery(repo, 'U1');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.hit.kind).toBe('part');
      if (res.hit.kind !== 'part') return;
      expect(res.hit.ref).toBe('U1');
      expect(res.hit.value).toBe('ESP32-S3-MINI');
      expect(res.hit.footprint).toContain('ESP32-S3-MINI');
      const gpio = res.hit.pins.find((p) => p.name === 'GPIO14');
      expect(gpio?.net).toBe('KEY_DAH');
      expect(res.hit.bom?.refdes).toBe('U1');
      expect(res.hit.mentions.some((m) => m.file === 'BOM.md' || m.file === 'PINOUT.md')).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('explains a net by listing attached pins', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(
        path.join(repo, '.copperhead', 'config.json'),
        JSON.stringify({ schematic: 'hardware/open-key.kicad_sch', docs: 'docs/' }),
        'utf8',
      );
      const res = await explainQuery(repo, 'KEY_DAH');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.hit.kind).toBe('net');
      if (res.hit.kind !== 'net') return;
      expect(res.hit.name).toBe('KEY_DAH');
      const refs = res.hit.pins.map((p) => `${p.ref}.${p.number}`);
      expect(refs).toEqual(expect.arrayContaining(['U1.5', 'R2.1']));
    } finally {
      await cleanup();
    }
  });

  it('explains REF.PIN by number and by pin name', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(
        path.join(repo, '.copperhead', 'config.json'),
        JSON.stringify({ schematic: 'hardware/open-key.kicad_sch', docs: 'docs/' }),
        'utf8',
      );
      const byNum = await explainQuery(repo, 'R2.1');
      expect(byNum.ok).toBe(true);
      if (!byNum.ok) return;
      expect(byNum.hit.kind).toBe('pin');
      if (byNum.hit.kind !== 'pin') return;
      expect(byNum.hit.ref).toBe('R2');
      expect(byNum.hit.number).toBe('1');
      expect(byNum.hit.net).toBe('KEY_DAH');

      const byName = await explainQuery(repo, 'U1.GPIO14');
      expect(byName.ok).toBe(true);
      if (!byName.ok) return;
      expect(byName.hit.kind).toBe('pin');
      if (byName.hit.kind !== 'pin') return;
      expect(byName.hit.ref).toBe('U1');
      expect(byName.hit.net).toBe('KEY_DAH');
    } finally {
      await cleanup();
    }
  });

  it('resolves a unique pin name without a refdes', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(
        path.join(repo, '.copperhead', 'config.json'),
        JSON.stringify({ schematic: 'hardware/open-key.kicad_sch', docs: 'docs/' }),
        'utf8',
      );
      const res = await explainQuery(repo, 'GPIO14');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.hit.kind).toBe('pin');
      if (res.hit.kind !== 'pin') return;
      expect(res.hit.ref).toBe('U1');
      expect(res.hit.net).toBe('KEY_DAH');
    } finally {
      await cleanup();
    }
  });

  it('is case-insensitive and suggests nearby names on a miss', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(
        path.join(repo, '.copperhead', 'config.json'),
        JSON.stringify({ schematic: 'hardware/open-key.kicad_sch', docs: 'docs/' }),
        'utf8',
      );
      const folded = await explainQuery(repo, 'u1');
      expect(folded.ok).toBe(true);

      const miss = await explainQuery(repo, 'KEY_DAHX');
      expect(miss.ok).toBe(false);
      if (miss.ok) return;
      expect(miss.error).toMatch(/nothing named KEY_DAHX/);
      expect(miss.suggestions).toEqual(expect.arrayContaining(['KEY_DAH']));
    } finally {
      await cleanup();
    }
  });

  it('fails clearly with no schematic configured', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      const res = await explainQuery(repo, 'U1');
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toMatch(/no schematic configured/);
    } finally {
      await cleanup();
    }
  });
});

describe('formatExplain', () => {
  it('prints pins and a miss with suggestions', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const hit = await runExplain(repo, 'R1');
      expect(hit.result.ok).toBe(true);
      expect(hit.text).toContain('R1');
      expect(hit.text).toContain('10k');

      const miss = formatExplain({ ok: false, error: 'nothing named ZX', suggestions: ['U1'] });
      expect(miss).toContain('nothing named ZX');
      expect(miss).toContain('did you mean: U1');
    } finally {
      await cleanup();
    }
  });
});

describe('copperhead explain (CLI)', () => {
  it('exits 0 with prose, and --json is machine-readable', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const prose = await cli(repo, 'explain', 'U1');
      expect(prose.exitCode).toBe(0);
      expect(prose.stdout).toContain('U1');
      expect(prose.stdout).toContain('GPIO14');

      const json = await cli(repo, '--json', 'explain', 'GND');
      expect(json.exitCode).toBe(0);
      const parsed = JSON.parse(json.stdout) as { ok: true; hit: { kind: string; name: string } };
      expect(parsed.ok).toBe(true);
      expect(parsed.hit.kind).toBe('net');
      expect(parsed.hit.name).toBe('GND');
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('exits 1 for an unknown query, with suggestions in JSON', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const res = await cli(repo, '--json', 'explain', 'NOPE');
      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.stdout) as { ok: false; error: string; suggestions: string[] };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/NOPE/);
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('prints JSON on a read error when --json is set', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await mkdir(path.join(repo, '.copperhead'), { recursive: true });
      await writeFile(path.join(repo, '.copperhead', 'config.json'), '{ not json', 'utf8');
      const res = await cli(repo, '--json', 'explain', 'U1');
      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.stdout) as { ok: false; error: string; suggestions: string[] };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.length).toBeGreaterThan(0);
      expect(parsed.suggestions).toEqual([]);
    } finally {
      await cleanup();
    }
  }, 60_000);
});

describe('copperhead explain (a name that starts with a dash)', () => {
  // negative rails, as an analog board has them: the two 3V3 labels become -5V (U1.1, R1.1) and the two EN
  // labels -VBAT (U1.2, R1.2). -VBAT starts with the version flag, -5V with a digit.
  async function negativeRails() {
    const fx = await tempFixtureRepo();
    const sch = path.join(fx.repo, 'hardware', 'open-key.kicad_sch');
    const text = await readFile(sch, 'utf8');
    const renamed = text
      .replaceAll('(global_label "3V3"', '(global_label "-5V"')
      .replaceAll('(global_label "EN"', '(global_label "-VBAT"');
    await writeFile(sch, renamed, 'utf8');
    await mkdir(path.join(fx.repo, '.copperhead'), { recursive: true });
    await writeFile(
      path.join(fx.repo, '.copperhead', 'config.json'),
      JSON.stringify({ schematic: 'hardware/open-key.kicad_sch', docs: 'docs/' }),
      'utf8',
    );
    return fx;
  }
  // like cli(), without the --repo in front
  const bare = (...args: string[]) =>
    execa('npx', ['tsx', 'src/cli.ts', ...args], { cwd: ROOT, reject: false, env: { NO_COLOR: '1' } });
  type Net = { ok: true; hit: { kind: string; name: string; pins: { ref: string; number: string }[] } };

  it.each([
    ['-5V', ['R1.1', 'U1.1']],
    ['-VBAT', ['R1.2', 'U1.2']],
  ])('looks up %s without a --, with the options on either side of it', async (name, pins) => {
    const { repo, cleanup } = await negativeRails();
    try {
      const prose = await cli(repo, 'explain', name);
      expect(prose.exitCode, prose.stderr).toBe(0);
      expect(prose.stdout).toContain(`net ${name}`);
      for (const pin of pins) expect(prose.stdout).toContain(pin);

      for (const args of [
        ['--json', 'explain', name],
        ['explain', '--json', name],
        ['explain', name, '--json'],
      ]) {
        const json = await cli(repo, ...args);
        expect(json.exitCode, `${args.join(' ')}: ${json.stderr}`).toBe(0);
        const parsed = JSON.parse(json.stdout) as Net;
        expect(parsed.hit.kind).toBe('net');
        expect(parsed.hit.name).toBe(name);
        expect(parsed.hit.pins.map((p) => `${p.ref}.${p.number}`)).toEqual(pins);
      }

      // --repo after the name, as well as before it
      const after = await bare('explain', name, '--repo', repo);
      expect(after.exitCode, after.stderr).toBe(0);
      expect(after.stdout).toContain(`net ${name}`);

      // with a second word, the first still wins, as it does for two ordinary names
      const two = await cli(repo, 'explain', name, 'U1');
      expect(two.exitCode, two.stderr).toBe(0);
      expect(two.stdout).toContain(`net ${name}`);
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('says "nothing named" for a missing name that starts with a dash, not "unknown option"', async () => {
    const { repo, cleanup } = await negativeRails();
    try {
      const res = await cli(repo, 'explain', '-9V');
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toContain('nothing named -9V');
      expect(res.stderr).not.toContain('unknown option');
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('still reads --, -V, -h and a mistyped long option as options', async () => {
    const { repo, cleanup } = await negativeRails();
    try {
      const { version } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };

      const dashes = await cli(repo, 'explain', '--', '-5V');
      expect(dashes.exitCode, dashes.stderr).toBe(0);
      expect(dashes.stdout).toContain('net -5V');

      // a name that starts with two dashes still needs a -- of its own
      const longName = await cli(repo, 'explain', '--', '--odd');
      expect(longName.exitCode).toBe(1);
      expect(longName.stdout).toContain('nothing named --odd');

      const ver = await cli(repo, 'explain', '-V');
      expect(ver.exitCode).toBe(0);
      expect(ver.stdout.trim()).toBe(version);

      const help = await cli(repo, 'explain', '-h');
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain('Usage: copperhead explain');

      const typo = await cli(repo, 'explain', '--jsno');
      expect(typo.exitCode).toBe(1);
      expect(typo.stderr).toContain("unknown option '--jsno'");
      expect(typo.stderr).toContain('Did you mean --json?');
    } finally {
      await cleanup();
    }
  }, 120_000);
});
