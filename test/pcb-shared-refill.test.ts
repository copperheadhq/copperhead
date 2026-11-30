import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { refreshZoneFills, ZoneRefillUnavailableError } from '../src/kicad/zones.js';
import { materialize } from '../src/pcb/engines/candidates.js';
import type { PlacementResult } from '../src/pcb/engines/contracts.js';
import type { Invocation } from '../src/pcb/engines/runner.js';
import { applyCandidate } from '../src/pcb/ir/kicad/export.js';
import { importBoard } from '../src/pcb/ir/kicad/import.js';
import { loadProfile } from '../src/pcb/verify/profiles/index.js';

const fixtures = path.join(import.meta.dirname, 'fixtures', 'zones');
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
  it('materializes the shared filler result under the custom rules', async () => {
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

  it('verifies refreshed pours from the CLI without changing the input bytes', async () => {
    const { repo, sourceText, boardPath } = await project();
    const result = await execa(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', '--repo', repo, '--json', 'pcb', 'verify', boardPath,
    ], { reject: false, timeout: 120_000 });
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).metrics.unrouted_count).toBe(0);
    expect(await readFile(boardPath, 'utf8')).toBe(sourceText);
  });
});
