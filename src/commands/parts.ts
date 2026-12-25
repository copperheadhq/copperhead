/**
 * `copperhead parts import | render | check | accept` (changes
 * add-structured-part-specs and add-part-verification): the human commands
 * for the parts manifest, the source of truth for parts, and for the
 * decisions recorded beside its verification. Deterministic, LLM-free and
 * network-free, like `check` and `export`; this module must never import a
 * provider or network code (`parts verify` lives in src/research/verify.ts).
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
import { mpnKey } from '../kicad/parts/manufacturers.js';
import { rfc3339, systemNow } from '../research/clock.js';
import { refsLabel, storeOutcomes } from '../research/gates.js';
import {
  RecordFileError,
  applyAcceptances,
  factDigest,
  findRecord,
  readRecordFile,
  recordPath,
  writeRecordFile,
  type Acceptance,
  type Status,
  type WebResult,
} from '../research/record.js';
import { targetsOf, type VerifyTarget } from '../research/target.js';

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

// ---- parts accept (add-part-verification D17, D26) ----

export interface PartsAcceptOptions {
  repoRoot: string;
  /** A ref, a component id, or an alternate's MPN. */
  name: string;
  field: string;
  source: string;
  /** The page, for `--source web`: a web acceptance covers one page. */
  url?: string;
  reason?: string;
  now?: () => number;
  /** Configured credential values the write must not carry (D14); the env's by default. */
  secrets?: () => readonly string[];
}

export interface PartsAcceptResult {
  recordPath: string;
  /** Index of the new entry in `acceptances`. */
  index: number;
  acceptance: Acceptance;
  refs: string[];
  /** The component's computed status and web result once the acceptance applies. */
  status: Status;
  web?: WebResult;
  /** What the source said, as it wrote it. */
  raw: string;
}

const IDENTITY_FIELDS = new Set(['mpn', 'manufacturer']);

/**
 * Record a person's decision that one source is wrong about one field of one
 * part: offline, appended to the record file's `acceptances`, bound to the
 * part's input digest and to that source's value (and page, for the web).
 * Every refusal is a PartsError and writes nothing.
 */
export async function runPartsAccept(o: PartsAcceptOptions): Promise<PartsAcceptResult> {
  const reason = (o.reason ?? '').trim();
  const nothing = 'Nothing was written.';
  if (!reason) throw new PartsError(`parts accept needs --reason <text>: why the source is wrong and the manifest right; it is committed with the acceptance. ${nothing}`);
  if (IDENTITY_FIELDS.has(o.field)) {
    throw new PartsError(`an ${o.field} mismatch cannot be accepted: a wrong ${o.field === 'mpn' ? 'MPN' : 'maker'} behind a part number places a different part (#535); fix the manifest instead. ${nothing}`);
  }
  if (o.source === 'web' && !o.url) throw new PartsError(`--source web needs --url <url>: a web acceptance covers one page, and another page stating the same value is a separate finding. ${nothing}`);
  if (o.source !== 'web' && o.url !== undefined) throw new PartsError(`--url is only for --source web. ${nothing}`);

  const config = await loadConfig(o.repoRoot);
  const loaded = await loadManifest(path.join(o.repoRoot, config.docs));
  const manifestRel = path.join(config.docs, MANIFEST_FILENAME);
  if (loaded.state !== 'ok' || loaded.manifest.version < 2) throw new PartsError(`parts accept needs a valid version 2 ${manifestRel}. ${nothing}`);
  const recFile = recordPath(o.repoRoot, config.docs);
  const recRel = path.relative(o.repoRoot, recFile);
  if (!existsSync(recFile)) throw new PartsError(`no ${recRel}: there is no recorded mismatch to accept; \`copperhead parts verify\` records them. ${nothing}`);
  let file;
  try {
    file = await readRecordFile(recFile);
  } catch (err) {
    if (err instanceof RecordFileError) throw new PartsError(`${err.message}. ${nothing}`);
    throw err;
  }
  const targets = targetsOf(loaded.manifest).targets;

  // a ref or component names the component and its alternates; an alternate's MPN names that alternate
  const upper = o.name.toUpperCase();
  const own = targets.find((t) => t.alternate === undefined && (t.component === o.name || t.refs.some((r) => r.toUpperCase() === upper)));
  const pool: VerifyTarget[] = own ? targets.filter((t) => t.component === own.component) : targets.filter((t) => t.alternate !== undefined && mpnKey(t.alternate) === mpnKey(o.name));
  if (!pool.length) throw new PartsError(`${o.name} is not in ${manifestRel} as a verifiable ref, component or alternate MPN. ${nothing}`);

  const what = `${o.field} at ${o.source === 'web' ? `the web (${o.url})` : o.source}`;
  const hits = [];
  const open: string[] = [];
  let stale = false;
  for (const t of pool) {
    const rec = findRecord(file, t);
    if (!rec) continue;
    if (rec.inputDigest !== t.inputDigest) {
      stale = true;
      continue;
    }
    for (const v of applyAcceptances(rec, file.acceptances)) {
      if (v.result !== 'mismatch') continue;
      if (v.field === o.field && v.source === o.source && (o.source !== 'web' || v.url === o.url)) hits.push({ t, rec, v });
      else if (v.accepted === undefined) open.push(`${v.field} --source ${v.source}${v.url ? ` --url ${v.url}` : ''}${t.alternate ? ` (alternate ${t.alternate})` : ''}`);
    }
  }
  const label = refsLabel(pool[0]!.refs, pool[0]!.component);
  if (!hits.length) {
    const hint = open.length ? ` Its current mismatches: ${open.join('; ')}.` : stale ? ' Its record is stale (the part data changed since it was verified); `copperhead parts verify` checks it again.' : '';
    throw new PartsError(`${label} has no current ${what} mismatch to accept.${hint} ${nothing}`);
  }
  if (hits.length > 1) {
    throw new PartsError(`${label} and its alternates have more than one ${what} mismatch (${hits.map((h) => h.t.alternate ?? h.t.component).join(', ')}); name the one to accept by its MPN. ${nothing}`);
  }
  const { t, rec, v } = hits[0]!;
  if (v.accepted !== undefined) throw new PartsError(`the ${what} mismatch of ${label} is already accepted (acceptances[${v.accepted}]: ${file.acceptances[v.accepted]!.reason}). ${nothing}`);
  const fact = v.facts.length ? rec.facts[v.facts[0]!] : undefined;
  if (fact?.raw === undefined) throw new PartsError(`the ${what} mismatch of ${label} carries no committed value to bind an acceptance to; this version accepts only sources that commit their values. ${nothing}`);

  const acceptance: Acceptance = {
    component: rec.component,
    ...(rec.alternate !== undefined ? { alternate: rec.alternate } : {}),
    field: o.field,
    source: o.source,
    ...(o.source === 'web' ? { url: o.url! } : {}),
    inputDigest: rec.inputDigest,
    factDigest: factDigest(fact, o.source === 'web' ? v.url : undefined),
    reason,
    acceptedAt: rfc3339((o.now ?? systemNow)()),
  };
  const { file: out } = storeOutcomes({ records: file.records, acceptances: [...file.acceptances, acceptance] }, targets, new Set([rec.component]));
  await writeRecordFile(recFile, out, o.secrets?.());
  const stored = findRecord(out, { component: rec.component })!;
  return {
    recordPath: recRel,
    index: out.acceptances.length - 1,
    acceptance,
    refs: t.refs,
    status: stored.status,
    ...(stored.web ? { web: stored.web } : {}),
    raw: fact.raw,
  };
}
