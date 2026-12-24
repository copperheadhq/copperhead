/**
 * `copperhead parts import | render | check` (change add-structured-part-specs):
 * the human commands for the parts manifest, the source of truth for parts.
 * Deterministic, LLM-free and network-free, like `check` and `export`; this
 * module must never import a provider.
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { MANIFEST_FILENAME } from '../kicad/parts/manifest.js';
import { loadManifest, invalidManifestDetail } from '../kicad/parts/resolve.js';
import { renderManifest } from '../kicad/parts/render.js';
import { checkPartData, type PartRecord } from '../kicad/parts/data.js';
import { importBom, unreadV1Keys, upgradeManifest } from '../kicad/parts/import.js';
import { validateHere } from '../kicad/parts/stage.js';
import { listSymbols } from '../kicad/sexp.js';
import type { ManifestFinding } from '../kicad/parts/manifest.js';

export class PartsError extends Error {}

const canon = (s: string): string => s.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n+$/, '');

/** A sortable, filesystem-safe stamp; milliseconds so two runs in a second do not collide. */
const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * Copy files about to be overwritten into `.copperhead/backups/<stamp>/`,
 * returning their repo-relative backup paths. A hand-written BOM.md can hold
 * prose and tables no manifest carries; it is never simply overwritten.
 */
async function backUp(repoRoot: string, rels: string[]): Promise<string[]> {
  const present = rels.filter((r) => existsSync(path.join(repoRoot, r)));
  if (!present.length) return [];
  const dirRel = path.join('.copperhead', 'backups', stamp());
  await mkdir(path.join(repoRoot, dirRel), { recursive: true });
  // copies of files the repo already tracks: never committed, or a run's `git add -A` would sweep them in
  const ignore = path.join(repoRoot, '.copperhead', 'backups', '.gitignore');
  if (!existsSync(ignore)) await writeFile(ignore, '*\n', 'utf8');
  const out: string[] = [];
  for (const rel of present) {
    const dest = path.join(dirRel, path.basename(rel));
    await copyFile(path.join(repoRoot, rel), path.join(repoRoot, dest));
    out.push(dest);
  }
  return out;
}

export interface PartsImportOptions {
  repoRoot: string;
  /** Rebuild a version 2 (or unreadable) manifest from BOM.md, discarding what BOM.md does not show. */
  force?: boolean;
  /** Report what the import would write; write nothing. */
  dryRun?: boolean;
}

export interface PartsImportResult {
  /** What the manifest was built from. */
  source: 'bom-md' | 'manifest-v1';
  manifestPath: string;
  bomPath: string;
  parts: number;
  /** Whether files were written (false on --dry-run). */
  written: boolean;
  /** Where the previous BOM.md and manifest were copied before being replaced. */
  backups: string[];
  /** What the import could not fill in. */
  notes: string[];
  /** What the export's completeness gate will still ask for. */
  gaps: ManifestFinding[];
  errors: ManifestFinding[];
  /** What `draft_bom` would still ask for before drafting from this manifest (a group, an installed symbol). Never stops the import. */
  draftFindings: string[];
  json: string;
}

/**
 * Build `docs/parts.intent.json` version 2 from BOM.md (no manifest yet) or
 * from a version 1 manifest, then render BOM.md from it. Refuses to replace a
 * version 2 manifest without `force`, and writes nothing when the import
 * found a row it cannot represent or would change any supplier export.
 */
export async function runPartsImport(opts: PartsImportOptions): Promise<PartsImportResult> {
  const config = await loadConfig(opts.repoRoot);
  const docsDir = path.join(opts.repoRoot, config.docs);
  const manifestRel = path.join(config.docs, MANIFEST_FILENAME);
  const bomRel = path.join(config.docs, 'BOM.md');
  const loaded = await loadManifest(docsDir);

  // the sheet already says which symbol each part is drawn with
  const symbolsOf = async (): Promise<Map<string, string>> => {
    const sch = config.schematic && path.join(opts.repoRoot, config.schematic);
    const symbols = sch && existsSync(sch) ? await listSymbols(sch) : [];
    return new Map(symbols.map((s) => [s.ref, s.libId]));
  };

  let result;
  let source: PartsImportResult['source'];
  if (loaded.state === 'ok' && loaded.manifest.version < 2) {
    result = upgradeManifest(loaded.manifest, await symbolsOf());
    result.notes.push(...unreadV1Keys(await readFile(path.join(opts.repoRoot, manifestRel), 'utf8')));
    source = 'manifest-v1';
  } else {
    if (loaded.state === 'ok' && !opts.force) {
      throw new PartsError(
        `${manifestRel} is already version ${loaded.manifest.version}; edit it directly and run \`copperhead parts render\` (--force rebuilds it from BOM.md, discarding every field BOM.md does not show)`,
      );
    }
    if (loaded.state === 'invalid' && !opts.force) {
      throw new PartsError(`${manifestRel} exists but is not a valid parts manifest (${invalidManifestDetail(loaded.findings)}); fix it, or pass --force to rebuild it from BOM.md`);
    }
    const bomAbs = path.join(opts.repoRoot, bomRel);
    if (!existsSync(bomAbs)) throw new PartsError(`no ${bomRel} to import`);
    result = importBom(await readFile(bomAbs, 'utf8'), await symbolsOf());
    source = 'bom-md';
  }

  if (!result.manifest || !result.json) {
    throw new PartsError(`nothing was written; the import stopped on ${result.errors.length} problem(s):\n${result.errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  const report = checkPartData(result.manifest);
  const said = new Set(report.errors.map((e) => e.detail));
  const validation = await validateHere(opts.repoRoot, config, result.manifest, { maxFindings: Infinity });
  const base: PartsImportResult = {
    source,
    manifestPath: manifestRel,
    bomPath: bomRel,
    parts: result.manifest.parts.length,
    written: false,
    backups: [],
    notes: result.notes,
    gaps: report.gaps,
    errors: report.errors,
    draftFindings: validation.findings.map((f) => f.detail).filter((d) => !said.has(d)),
    json: result.json,
  };
  if (opts.dryRun) return base;

  const backups = await backUp(opts.repoRoot, [bomRel, manifestRel]);
  // both files or neither: each is written beside itself first and renamed into place, so a
  // failed write (a full disk, a read-only file) leaves the old pair and says where the backups are
  const writes = [
    { abs: path.join(opts.repoRoot, manifestRel), text: result.json },
    { abs: path.join(opts.repoRoot, bomRel), text: renderManifest(result.manifest) },
  ].map((w) => ({ ...w, tmp: `${w.abs}.copperhead-tmp` }));
  const replaced: typeof writes = [];
  try {
    for (const w of writes) await writeFile(w.tmp, w.text, 'utf8');
    for (const w of writes) {
      await rename(w.tmp, w.abs);
      replaced.push(w);
    }
  } catch (err) {
    for (const w of writes) await rm(w.tmp, { force: true }).catch(() => undefined);
    // a later rename failed after an earlier one landed (BOM.md held open on Windows): put the
    // earlier file back from its backup, or remove it when there was none, so neither is changed
    const unrestored: string[] = [];
    for (const w of replaced) {
      const backup = backups.find((b) => path.basename(b) === path.basename(w.abs));
      try {
        if (backup) await copyFile(path.join(opts.repoRoot, backup), w.abs);
        else await rm(w.abs, { force: true });
      } catch {
        unrestored.push(path.relative(opts.repoRoot, w.abs));
      }
    }
    const kept = backups.length ? `; the files it was replacing are kept at ${backups.join(', ')}` : '';
    const left = unrestored.length ? `; ${unrestored.join(' and ')} could not be put back and holds the new version` : '';
    throw new PartsError(`could not write ${manifestRel} and ${bomRel} (${(err as Error).message})${kept}${left}`);
  }
  return { ...base, written: true, backups };
}

export interface PartsRenderResult {
  bomPath: string;
  /** False when BOM.md already was the render. */
  changed: boolean;
  backups: string[];
}

/** Re-render BOM.md from the manifest: the step after every edit to the manifest. */
export async function runPartsRender(repoRoot: string): Promise<PartsRenderResult> {
  const config = await loadConfig(repoRoot);
  const manifestRel = path.join(config.docs, MANIFEST_FILENAME);
  const bomRel = path.join(config.docs, 'BOM.md');
  const loaded = await loadManifest(path.join(repoRoot, config.docs));
  if (loaded.state === 'absent') throw new PartsError(`no ${manifestRel}; run \`copperhead parts import\` to create it from BOM.md`);
  if (loaded.state === 'invalid') throw new PartsError(`${manifestRel} is not a valid parts manifest (${invalidManifestDetail(loaded.findings)}); nothing was rendered`);
  const rendered = renderManifest(loaded.manifest);
  const bomAbs = path.join(repoRoot, bomRel);
  if (existsSync(bomAbs) && canon(await readFile(bomAbs, 'utf8')) === canon(rendered)) return { bomPath: bomRel, changed: false, backups: [] };
  // a BOM.md that differs from the render holds hand edits: keep a copy
  const backups = await backUp(repoRoot, [bomRel]);
  await writeFile(bomAbs, rendered, 'utf8');
  return { bomPath: bomRel, changed: true, backups };
}

export interface PartsCheckResult {
  ok: boolean;
  manifestPath: string;
  state: 'absent' | 'invalid' | 'ok';
  version: number | null;
  /** SHA-256 of the version 2 manifest's content; null otherwise. */
  manifestSha256: string | null;
  /** Why the file is not a manifest, when it is not. */
  shapeFindings: ManifestFinding[];
  errors: ManifestFinding[];
  gaps: ManifestFinding[];
  /** Suspicious but possibly right; never affects `ok`. */
  warnings: ManifestFinding[];
  parts: PartRecord[];
}

/**
 * The manifest's part data, judged as the export judges it. `ok` is false for
 * a missing or unreadable manifest, wrong data, or missing data: the CI gate
 * for "this BOM is ready to order". A version 1 manifest has no structured
 * data to judge and is ok.
 */
export async function runPartsCheck(repoRoot: string): Promise<PartsCheckResult> {
  const config = await loadConfig(repoRoot);
  const manifestRel = path.join(config.docs, MANIFEST_FILENAME);
  const loaded = await loadManifest(path.join(repoRoot, config.docs));
  if (loaded.state !== 'ok') {
    return { ok: false, manifestPath: manifestRel, state: loaded.state, version: null, manifestSha256: null, shapeFindings: loaded.state === 'invalid' ? loaded.findings : [], errors: [], gaps: [], warnings: [], parts: [] };
  }
  const report = checkPartData(loaded.manifest);
  return {
    ok: report.errors.length === 0 && report.gaps.length === 0,
    manifestPath: manifestRel,
    state: 'ok',
    version: loaded.manifest.version,
    manifestSha256: loaded.manifest.sha256 ?? null,
    shapeFindings: [],
    errors: report.errors,
    gaps: report.gaps,
    warnings: report.warnings,
    parts: report.records,
  };
}
