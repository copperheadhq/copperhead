import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutConstraintProblem, loadConstraints } from '../src/memory/constraints.js';
import { formatNetClassGaps, netClassGaps, netClassOf, wildcardMatch } from '../src/routing-engine/netclass.js';
import { dispatchTool, type RunContext } from '../src/agent/tools.js';
import { ObligationsLedger } from '../src/agent/ledger.js';
import { Transcript } from '../src/agent/transcript.js';
import { loadConfig } from '../src/config.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';

/**
 * add-autoroute-stage design D8: layout budgets name their nets
 * (AC-24.19, AC-24.20) and are checked against net classes (AC-24.17).
 */

async function makeCtx(repo: string): Promise<RunContext> {
  const transcript = new Transcript(repo);
  await transcript.init();
  return {
    repoRoot: repo,
    config: await loadConfig(repo),
    transcript,
    ledger: new ObligationsLedger(),
    runId: 'test-run',
    interactive: false,
    confirm: async () => true,
    editsUnlocked: true,
    changeId: null,
    proposalValidated: false,
    filesTouched: new Set(),
    decisions: [],
    lastErc: null,
    lastDrc: null,
    lastLegibility: null,
    lastScore: null,
    repairCycles: 0,
    finishRequest: null,
  };
}

describe('layoutConstraintProblem', () => {
  const nets = new Set(['3V3', 'GND', '/DIV']);
  it('accepts a complete layout constraint and leaves plain ones alone', () => {
    expect(layoutConstraintProblem({ kind: 'track-width', nets: ['3V3', 'GND'], min: 0.5 }, nets)).toBeNull();
    expect(layoutConstraintProblem({ min: 3 }, nets)).toBeNull();
  });
  it('needs kind, nets and min together', () => {
    expect(layoutConstraintProblem({ nets: ['GND'] }, nets)).toMatch(/nets is given without kind/);
    expect(layoutConstraintProblem({ kind: 'width', nets: ['GND'], min: 1 }, nets)).toMatch(/kind "width" is not one of/);
    expect(layoutConstraintProblem({ kind: 'clearance', min: 1 }, nets)).toMatch(/needs nets/);
    expect(layoutConstraintProblem({ kind: 'clearance', nets: ['GND'] }, nets)).toMatch(/needs min/);
  });
  it('names unknown nets, with the netlist spelling when close', () => {
    expect(layoutConstraintProblem({ kind: 'track-width', nets: ['VBUS_IN', 'DIV', '3v3'], min: 1 }, nets)).toBe(
      'the schematic has no net named "VBUS_IN", "DIV" (did you mean "/DIV"?), "3v3" (did you mean "3V3"?); name nets exactly as the netlist does',
    );
  });
  it('takes names as given when there is no schematic yet', () => {
    expect(layoutConstraintProblem({ kind: 'track-width', nets: ['VBUS'], min: 1 }, null)).toBeNull();
  });
});

describe('record_constraint with kind and nets (AC-24.19, AC-24.20)', () => {
  it('stores a layout budget with its nets and opens obligations as usual (AC-24.19)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const ctx = await makeCtx(repo);
      const res = await dispatchTool(ctx, 'record_constraint', {
        key: 'trace.min_width_power_mm',
        min: 0.5,
        kind: 'track-width',
        nets: ['3V3', 'GND'],
        source: 'docs/SPEC.md',
        affects: ['U1'],
      });
      expect(res).toContain('constraint trace.min_width_power_mm recorded');
      expect((await loadConstraints(repo))['trace.min_width_power_mm']).toMatchObject({ min: 0.5, kind: 'track-width', nets: ['3V3', 'GND'] });
      expect(ctx.ledger.openOfKind('affects-revisit')).toHaveLength(1);
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('refuses an unknown net and leaves the registry unchanged (AC-24.20)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const ctx = await makeCtx(repo);
      const before = await loadConstraints(repo);
      const res = await dispatchTool(ctx, 'record_constraint', {
        key: 'trace.min_width_vbus_mm',
        min: 2,
        kind: 'track-width',
        nets: ['VBUS_IN'],
        source: 'docs/SPEC.md',
        affects: ['layout'],
      });
      expect(res).toContain('constraint trace.min_width_vbus_mm not recorded: the schematic has no net named "VBUS_IN"');
      expect(await loadConstraints(repo)).toEqual(before);
      expect(ctx.ledger.openOfKind('affects-revisit')).toHaveLength(0);
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('takes the nets as given when KiCad cannot export the schematic\'s netlist (/ship finding 5)', async () => {
    const { repo, cleanup } = await tempFixtureRepo();
    try {
      await runInit({ repoRoot: repo, installHooks: false });
      const ctx = await makeCtx(repo);
      // a half-edited schematic: kicad-cli cannot load it, so there is no netlist to check against
      await writeFile(path.join(repo, ctx.config.schematic!), '(kicad_sch (version 20231120) (generator eeschema)\n  (symbol (lib_id "Device:R"', 'utf8');
      const res = await dispatchTool(ctx, 'record_constraint', {
        key: 'trace.min_width_vbus_mm',
        min: 2,
        kind: 'track-width',
        nets: ['VBUS_IN'],
        source: 'docs/SPEC.md',
        affects: ['layout'],
      });
      expect(res).toContain('constraint trace.min_width_vbus_mm recorded');
      expect((await loadConstraints(repo))['trace.min_width_vbus_mm']).toMatchObject({ min: 2, kind: 'track-width', nets: ['VBUS_IN'] });
    } finally {
      await cleanup();
    }
  }, 60_000);
});

describe('netClassGaps (AC-24.17)', () => {
  const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'route');
  const project = readFileSync(path.join(FIX, 'placed.kicad_pro'), 'utf8');
  const width = (min: number, nets: string[]) => ({ 'trace.min_width_power_mm': { min, kind: 'track-width' as const, nets, source: 's', affects: [] } });

  it('matches KiCad wildcards and resolves assignment, pattern, then Default', () => {
    expect(wildcardMatch('V*', 'VCC')).toBe(true);
    expect(wildcardMatch('/DI?', '/DIV')).toBe(true);
    expect(wildcardMatch('VCC', 'VCC_IN')).toBe(false);
    const s = { netclass_assignments: { SIG_IN: 'Signal' }, netclass_patterns: [{ netclass: 'Power', pattern: 'V*' }] };
    expect(netClassOf(s, 'SIG_IN')).toBe('Signal');
    expect(netClassOf(s, 'VCC')).toBe('Power');
    expect(netClassOf(s, 'GND')).toBe('Default');
  });

  it('pattern-assigned nets in a wide enough class pass', () => {
    expect(netClassGaps(project, width(0.5, ['VCC', 'GND']))).toEqual([]);
  });

  it('a net left in Default at 0.25 mm fails, naming the constraint and the net', () => {
    const gaps = netClassGaps(project, width(0.5, ['VCC', 'SIG_IN']));
    expect(gaps).toEqual([{ constraint: 'trace.min_width_power_mm', kind: 'track-width', min: 0.5, net: 'SIG_IN', netClass: 'Default', actual: 0.25 }]);
    expect(formatNetClassGaps(gaps)).toBe(
      'trace.min_width_power_mm: net SIG_IN is in net class Default, whose track width is 0.25 mm; it must be at least 0.5 mm',
    );
  });

  it('checks clearance too, and ignores constraints that are not layout budgets', () => {
    const reg = {
      'clear.hv_mm': { min: 0.4, kind: 'clearance' as const, nets: ['VCC'], source: 's', affects: [] },
      'power.sleep_uA': { max: 25, source: 's', affects: [] },
    };
    expect(netClassGaps(project, reg)).toEqual([{ constraint: 'clear.hv_mm', kind: 'clearance', min: 0.4, net: 'VCC', netClass: 'Power', actual: 0.3 }]);
  });

  it('a class without its own value inherits Default', () => {
    const p = { net_settings: { classes: [{ name: 'Default', track_width: 0.25 }, { name: 'Power', track_width: null }], netclass_patterns: [{ netclass: 'Power', pattern: 'VCC' }] } };
    expect(netClassGaps(p, width(0.5, ['VCC']))[0]).toMatchObject({ netClass: 'Power', actual: 0.25 });
  });
});
