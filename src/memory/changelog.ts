/**
 * docs/CHANGELOG.md (SPEC.md user-visible memory): the per-run design
 * changelog, append-only and newest first. One entry per successful run, and
 * one for the pipeline's routing commit (add-autoroute-stage).
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CopperheadConfig } from '../config.js';

export interface ChangelogEntry {
  changeId: string | null;
  request: string;
  files: string[];
  verification: string;
}

/** Add `entry` above the newest entry in `<docs>/CHANGELOG.md`, creating the file when it is missing. */
export async function appendChangelog(
  repoRoot: string,
  config: CopperheadConfig,
  entry: ChangelogEntry,
): Promise<void> {
  const p = path.join(repoRoot, config.docs, 'CHANGELOG.md');
  const date = new Date().toISOString().slice(0, 10);
  const block = [
    ``,
    `## ${date} — ${entry.request}`,
    ``,
    `- Change: ${entry.changeId ?? 'n/a'}`,
    `- Files: ${entry.files.join(', ') || '(none)'}`,
    `- Verification: ${entry.verification}`,
  ].join('\n');
  let text: string;
  try {
    text = await readFile(p, 'utf8');
  } catch {
    text = '# Design changelog\n\nAppend-only, newest first. One entry per successful copperhead run.\n';
  }
  // newest first: insert right after the header block (first blank line after content start)
  const lines = text.split('\n');
  let insertAt = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.startsWith('## ')) {
      insertAt = i;
      break;
    }
  }
  lines.splice(insertAt, 0, ...block.split('\n').slice(1), '');
  await writeFile(p, lines.join('\n'), 'utf8');
}
