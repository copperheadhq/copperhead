import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Exercise the script's exit status and writes without touching the pinned boards.
describe.skipIf(process.platform === 'win32')('reference board comparison script', () => {
  let root: string;
  const reference = (board: string, ext: string) =>
    path.join(root, 'manual-tests/reference-boards', board, 'reference', 'demo.' + ext);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'refboards-'));
    mkdirSync(path.join(root, 'scripts'));
    copyFileSync('scripts/draft-reference-boards.sh', path.join(root, 'scripts/run.sh'));
    for (const board of ['first', 'second']) {
      const dir = path.join(root, 'manual-tests/reference-boards', board);
      mkdirSync(path.join(dir, 'reference'), { recursive: true });
      mkdirSync(path.join(dir, '.copperhead'));
      writeFileSync(path.join(dir, '.copperhead/config.json'), '{"schematic":"demo.kicad_sch"}');
      writeFileSync(reference(board, 'kicad_sch'), 'draft');
      writeFileSync(reference(board, 'png'), 'old image');
    }
    const stub = (bin: string, command: string) =>
      writeFileSync(path.join(root, bin), '#!/bin/bash\nset -eu\n' + command + '\n', { mode: 0o755 });
    stub('npx', 'printf draft > "$4/demo.kicad_sch"');
    stub('kicad-cli', `
      if [[ "$6" == */first/* && "$FAIL_AT" == svg ]]; then exit 2; fi
      mkdir -p "$6"
      printf '<svg><text>hidden</text></svg>' > "$6/demo.svg"
    `);
    stub('convert', `
      if [[ "$*" == */first/* && "$FAIL_AT" == png ]]; then exit 3; fi
      if grep -q hidden "$6"; then exit 4; fi
      printf image > "$7"
    `);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (failure: string, ...args: string[]) =>
    spawnSync('bash', ['scripts/run.sh', ...args], {
      cwd: root,
      env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, FAIL_AT: failure },
      encoding: 'utf8',
    });

  it.each(['svg', 'png'])('keeps comparing after a failed %s render', (step) => {
    const result = run(step);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('[first]');
    expect(result.stdout).toContain('[second] byte-identical');
  });

  it('still fails on a later schematic mismatch', () => {
    writeFileSync(reference('second', 'kicad_sch'), 'old');
    const result = run('png');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('[second] DIFFERS');
  });

  it('does not replace a reference schematic when its new PNG failed', () => {
    for (const board of ['first', 'second']) writeFileSync(reference(board, 'kicad_sch'), 'old');
    const result = run('png', '--update');
    expect(result.status).toBe(1);
    expect(readFileSync(reference('first', 'kicad_sch'), 'utf8')).toBe('old');
    expect(readFileSync(reference('first', 'png'), 'utf8')).toBe('old image');
    expect(readFileSync(reference('second', 'kicad_sch'), 'utf8')).toBe('draft');
    expect(readFileSync(reference('second', 'png'), 'utf8')).toBe('image');
  });
});
