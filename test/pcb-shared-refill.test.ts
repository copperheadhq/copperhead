import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { listZones, refreshZoneFills, ZoneRefillUnavailableError } from '../src/kicad/zones.js';
import { zoneRefillSupported } from '../src/kicad/cli.js';
import { materialize, readCandidateRules } from '../src/pcb/engines/candidates.js';
import type { PlacementResult } from '../src/pcb/engines/contracts.js';
import type { Invocation } from '../src/pcb/engines/runner.js';
import { applyCandidate } from '../src/pcb/ir/kicad/export.js';
import { importBoard } from '../src/pcb/ir/kicad/import.js';
import { loadProfile } from '../src/pcb/verify/profiles/index.js';

const fixtures = path.join(import.meta.dirname, 'fixtures', 'zones');
const canRefill = await zoneRefillSupported();
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project() {
  const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-shared-refill-'));
  dirs.push(repo);
  const sourceText = await readFile(path.join(fixtures, 'unfilled.kicad_pcb'), 'utf8');
  const projectText = await readFile(path.join(fixtures, 'zones.kicad_pro'), 'utf8');
  const boardPath = path.join(repo, 'board.kicad_pcb');
  await writeFile(boardPath, sourceText);
  await writeFile(path.join(repo, 'board.kicad_pro'), projectText);
  const workDir = path.join(repo, 'candidate');
  await mkdir(workDir);
  const inv = { workDir, engineId: 'fixture' } as Invocation<PlacementResult>;
  return { repo, sourceText, projectText, boardPath, inv };
}

describe('PCB verification and candidate refill (AC-23.6)', { timeout: 180_000 }, () => {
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

  it.skipIf(!canRefill)('verifies refreshed pours with local footprints without changing the input bytes', async () => {
    const { repo, sourceText, boardPath } = await project();
    const library = path.join(repo, 'local.pretty');
    await mkdir(library);
    await writeFile(path.join(repo, 'fp-lib-table'), [
      '(fp_lib_table (version 7)',
      '  (lib (name "test") (type "KiCad") (uri "${KIPRJMOD}/local.pretty") (options "") (descr "")))',
    ].join('\n'));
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
});
