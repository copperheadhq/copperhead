import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { listZones, refreshZoneFills, ZoneRefillUnavailableError } from '../src/kicad/zones.js';
import { kicadMajorVersion, zoneRefillSupported } from '../src/kicad/cli.js';
import { copyScratchFootprintTable, FP_LIB_TABLE } from '../src/kicad/libtable.js';
import { materialize, readCandidateRules } from '../src/pcb/engines/candidates.js';
import type { PlacementResult } from '../src/pcb/engines/contracts.js';
import type { Invocation } from '../src/pcb/engines/runner.js';
import { applyCandidate } from '../src/pcb/ir/kicad/export.js';
import { importBoard } from '../src/pcb/ir/kicad/import.js';
import { loadProfile } from '../src/pcb/verify/profiles/index.js';

const fixtures = path.join(import.meta.dirname, 'fixtures', 'zones');
const canRefill = await zoneRefillSupported();
const hasKicad = (await kicadMajorVersion()) !== null;
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project(subdir = '.') {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-shared-refill-'));
  dirs.push(repo);
  const sourceText = await readFile(path.join(fixtures, 'unfilled.kicad_pcb'), 'utf8');
  const projectText = await readFile(path.join(fixtures, 'zones.kicad_pro'), 'utf8');
  const boardDir = path.join(repo, subdir);
  await mkdir(boardDir, { recursive: true });
  const boardPath = path.join(boardDir, 'board.kicad_pcb');
  await writeFile(boardPath, sourceText);
  await writeFile(path.join(boardDir, 'board.kicad_pro'), projectText);
  const workDir = path.join(repo, 'candidate');
  await mkdir(workDir);
  const inv = { workDir, engineId: 'fixture' } as Invocation<PlacementResult>;
  return { repo, boardDir, sourceText, projectText, boardPath, inv };
}

describe('PCB verification and candidate refill (AC-23.6)', { timeout: 180_000 }, () => {
  it('keeps disabled and URI-based library table rows byte-identical', async () => {
    const { boardDir, inv } = await project('hardware');
    const table = [
      '(fp_lib_table (version 7)',
      '  (lib (name "disabled") (type "KiCad") (uri "${KIPRJMOD}/../disabled.pretty") (disabled))',
      '  (lib (name "remote") (type "Table") (uri "file:///shared/fp-lib-table")))',
    ].join('\n');
    await writeFile(path.join(boardDir, FP_LIB_TABLE), table);
    await copyScratchFootprintTable(boardDir, inv.workDir);
    expect(await readFile(path.join(inv.workDir, FP_LIB_TABLE), 'utf8')).toBe(table);
  });

  it('retains the original absolute location of a missing nested table', async () => {
    const { repo, boardDir, inv } = await project('hardware');
    const table = '(fp_lib_table (lib (name "missing") (type "Table") (uri "../missing-table")))';
    const missing = path.join(repo, 'missing-table').split(path.sep).join('/');
    await writeFile(path.join(boardDir, FP_LIB_TABLE), table);
    await copyScratchFootprintTable(boardDir, inv.workDir);
    expect(await readFile(path.join(inv.workDir, FP_LIB_TABLE), 'utf8')).toBe(table.replace('../missing-table', missing));
  });

  it('leaves a malformed library table for KiCad to diagnose', async () => {
    const { boardDir, inv } = await project();
    const table = '(fp_lib_table (lib (name "unfinished") (uri "${KIPRJMOD}/source.pretty")';
    await writeFile(path.join(boardDir, FP_LIB_TABLE), table);
    await copyScratchFootprintTable(boardDir, inv.workDir);
    expect(await readFile(path.join(inv.workDir, FP_LIB_TABLE), 'utf8')).toBe(table);
  });

  it.skipIf(!canRefill)('materializes the shared filler result under the custom rules', async () => {
    const { repo, sourceText, projectText, boardPath, inv } = await project();
    const rulesText = '(version 1)\n(rule "Fixture clearance" (constraint clearance (min 1.5mm)))\n';
    const { design } = importBoard({ boardText: sourceText, boardPath, projectText });
    const exportedText = applyCandidate(sourceText, design, {}).text;
    const defaultFill = await refreshZoneFills(boardPath, exportedText);
    await writeFile(path.join(repo, 'board.kicad_dru'), rulesText);
    const customFill = await refreshZoneFills(boardPath, exportedText);
    expect(customFill.text).not.toBe(defaultFill.text);
    const candidate = await materialize(inv, {}, { sourceText, projectText, rulesText, design, profile: loadProfile('jlcpcb-2layer') });
    expect(await readFile(candidate.pcbPath, 'utf8')).toBe(customFill.text);
    expect(await readFile(path.join(inv.workDir, 'candidate.kicad_dru'), 'utf8')).toBe(rulesText);
    expect(await readFile(boardPath, 'utf8')).toBe(sourceText);
    expect(candidate.fills).not.toHaveLength(0);
  });

  it('uses the selected project rules and removes old sidecars from a reused candidate directory', async () => {
    const { repo, sourceText, projectText, boardPath, inv } = await project();
    const selected = path.join(repo, 'different.kicad_pro');
    const selectedRules = path.join(repo, 'different.kicad_dru');
    const rulesText = '(version 1)\n(rule "Selected" (constraint clearance (min 1.5mm)))\n';
    await writeFile(selected, projectText);
    await writeFile(selectedRules, rulesText);
    await writeFile(path.join(repo, 'board.kicad_dru'), '(version 1)\n');
    expect(await readCandidateRules(boardPath, selected)).toEqual({ file: selectedRules, text: rulesText });
    const { design } = importBoard({ boardText: sourceText, boardPath, projectText });
    const opts = { sourceText, design, profile: loadProfile('jlcpcb-2layer'), noKicad: true };
    await materialize(inv, {}, { ...opts, projectText, rulesText });
    const ruleSidecar = path.join(inv.workDir, 'candidate.kicad_dru');
    expect(await readFile(ruleSidecar, 'utf8')).toBe(rulesText);
    await materialize(inv, {}, opts);
    await expect(readFile(ruleSidecar, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(inv.workDir, 'candidate.kicad_pro'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses legacy teardrops without writing or scoring the candidate', async () => {
    const { sourceText, projectText, boardPath, inv } = await project();
    const withTeardrop = sourceText.replace('(hatch edge 0.5)', '(hatch edge 0.5) (attr (teardrop padvia))');
    expect(withTeardrop).not.toBe(sourceText);
    const { design } = importBoard({ boardText: withTeardrop, boardPath, projectText });
    await expect(materialize(inv, {}, {
      sourceText: withTeardrop, projectText, design, profile: loadProfile('jlcpcb-2layer'),
    })).rejects.toBeInstanceOf(ZoneRefillUnavailableError);
    await expect(readFile(path.join(inv.workDir, 'candidate.kicad_pcb'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(inv.workDir, 'candidate.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(!canRefill).for(['local', 'sibling', 'nested'] as const)('verifies refreshed pours with %s library paths', async (location, { skip }) => {
    if (location === 'nested' && (await kicadMajorVersion() ?? 0) < 10) return skip();
    const { repo, boardDir, sourceText, projectText, boardPath } = await project('hardware');
    await writeFile(path.join(boardDir, 'board.kicad_pro'),
      projectText.replace('"lib_footprint_issues": "ignore"', '"lib_footprint_issues": "error"'));
    const library = path.join(location === 'local' ? boardDir : repo, 'shared footprints.pretty');
    await mkdir(library);
    const table = (name: string, type: string, uri: string) =>
      `(fp_lib_table (version 7)\n  (lib (name "${name}") (type "${type}") (uri "${uri}") (options "") (descr "")))`;
    const footprintUri = location === 'local' ? '${KIPRJMOD}/shared footprints.pretty' : '${KIPRJMOD}/../shared footprints.pretty';
    const originalTable = location === 'nested'
      ? table('external', 'Table', '../shared-fp-lib-table')
      : table('test', 'KiCad', footprintUri);
    const tablePath = path.join(boardDir, 'fp-lib-table');
    await writeFile(tablePath, originalTable);
    const nestedTablePath = path.join(repo, 'shared-fp-lib-table');
    const nestedTable = table('test', 'KiCad', footprintUri);
    if (location === 'nested') await writeFile(nestedTablePath, nestedTable);
    await writeFile(path.join(library, 'Conn_1x02.kicad_mod'), [
      '(footprint "Conn_1x02" (version 20240108) (generator pcbnew) (layer "F.Cu") (attr through_hole)',
      '  (pad "1" thru_hole circle (at 0 0) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask"))',
      '  (pad "2" thru_hole circle (at 2.54 0) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask")))',
    ].join('\n'));
    const result = await execa(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', '--repo', repo, '--json', 'pcb', 'verify', boardPath,
    ], { reject: false, timeout: 120_000 });
    expect(result.stderr).toBe('');
    const verification = JSON.parse(result.stdout);
    expect(verification.metrics.unrouted_count).toBe(0);
    expect(verification.diagnostics.map((diagnostic: { code: string }) => diagnostic.code)).not.toContain('drc.lib_footprint_issues');
    expect(await readFile(boardPath, 'utf8')).toBe(sourceText);
    expect(await readFile(tablePath, 'utf8')).toBe(originalTable);
    if (location === 'nested') expect(await readFile(nestedTablePath, 'utf8')).toBe(nestedTable);
  });

  it.skipIf(!canRefill)('checks captured board text when there are no pours to refill', async () => {
    const { sourceText, boardPath } = await project();
    let captured = sourceText;
    for (const { span } of listZones(sourceText).reverse()) {
      captured = captured.slice(0, span.start) + captured.slice(span.end);
    }
    const edited = 'changed on disk after reading the board';
    await writeFile(boardPath, edited);
    const check = await refreshZoneFills(boardPath, captured, { fullProject: true });
    expect(check.report?.source).toBe('drc');
    expect(check.text).toBe(captured);
    expect(await readFile(boardPath, 'utf8')).toBe(edited);
  });

  it.skipIf(!hasKicad)('runs DRC on a candidate that has no pours to refill', async () => {
    const { sourceText, boardPath, projectText, inv } = await project();
    let withoutPours = sourceText;
    for (const { span } of listZones(sourceText).reverse()) {
      withoutPours = withoutPours.slice(0, span.start) + withoutPours.slice(span.end);
    }
    const { design } = importBoard({ boardText: withoutPours, boardPath, projectText });
    const candidate = await materialize(inv, {}, { sourceText: withoutPours, design, projectText, profile: loadProfile('jlcpcb-2layer') });
    expect(candidate.fills).toHaveLength(0);
    expect(candidate.drc?.source).toBe('drc');
  });
});
