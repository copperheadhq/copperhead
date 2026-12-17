import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { checkDrift } from '../memory/drift.js';
import { buildExport, parseBom, SUPPLIERS, isSupplier, type Supplier, type ExportResult, type BomRow } from '../kicad/bom-export.js';
import { loadManifest, invalidManifestDetail } from '../kicad/parts/resolve.js';
import { manifestDrift } from '../kicad/parts/render.js';
import { checkPartData, type PartRecord } from '../kicad/parts/data.js';
import { manifestRows } from '../kicad/parts/rows.js';
import { PART_IDENTITY } from '../kicad/parts/manufacturers.js';
import { MANIFEST_FILENAME } from '../kicad/parts/manifest.js';

/**
 * `copperhead export bom` (capability supplier-bom-export): deterministic,
 * LLM-free, network-free — safe anywhere `check` is safe. This module must never
 * import a provider.
 */
export class ExportError extends Error {}

export interface ExportBomOptions {
  repoRoot: string;
  supplier: Supplier;
  boards: number;
  spares: number;
  includeUnverified: boolean;
  /** Export a version 2 manifest with required fields missing, as warnings (never with wrong data). */
  allowIncomplete?: boolean;
}

export interface ExportBomResult extends ExportResult {
  supplier: Supplier;
  /** Repo-relative path the CSV was written to. */
  outPath: string;
  /** What the rows were read from: the parts manifest, or BOM.md in a repo that has none yet. */
  source: 'manifest' | 'bom-md';
  /** The manifest's version, or null when read from BOM.md. */
  manifestVersion: number | null;
  /** SHA-256 of the version 2 manifest's content, so the CSV can be traced to it; null otherwise. */
  manifestSha256: string | null;
  /** The structured part data (the "BOM.json" view), or null when read from BOM.md. */
  parts: PartRecord[] | null;
}

/** Lines of a finding list, indented under a heading. */
const listed = (items: { detail: string }[]): string => items.map((f) => `  - ${f.detail}`).join('\n');

interface ExportSource {
  rows: BomRow[];
  source: 'manifest' | 'bom-md';
  manifestVersion: number | null;
  /** SHA-256 of the version 2 manifest's content, so the CSV can be traced to it; null otherwise. */
  manifestSha256: string | null;
  parts: PartRecord[] | null;
  /** Warnings the source adds ahead of the export's own. */
  notes: string[];
}

/**
 * The rows to order from (design D5). The parts manifest is the source of
 * truth when the repo has one: a manifest that does not parse, a BOM.md that
 * is not its render, or (version 2) part data that is wrong refuses the
 * export rather than falling back to BOM.md, and missing data refuses it
 * unless `allowIncomplete`. A repo with no manifest keeps the BOM.md path,
 * with a note naming the migration.
 */
async function exportSource(repoRoot: string, docs: string, schematic: string | null, allowIncomplete: boolean): Promise<ExportSource> {
  const docsDir = path.join(repoRoot, docs);
  const manifestRel = path.join(docs, MANIFEST_FILENAME);
  const loaded = await loadManifest(docsDir);
  if (loaded.state === 'invalid') {
    throw new ExportError(
      `${manifestRel} is not a valid parts manifest (${invalidManifestDetail(loaded.findings)}); fix it before ordering — \`copperhead parts check\` lists every finding`,
    );
  }

  if (loaded.state === 'absent' && !existsSync(path.join(docsDir, 'BOM.md'))) {
    throw new ExportError(`no ${path.join(docs, 'BOM.md')} to export — run copperhead init on an existing project, or copperhead create`);
  }

  // BOM.md must agree with the schematic, and with the manifest it is rendered from (checkDrift covers both).
  const drift = schematic && existsSync(path.join(repoRoot, schematic)) ? await checkDrift(repoRoot, docs, schematic) : await manifestDrift(docsDir);
  if (drift.length) {
    const lines = drift.map((m) => `  - ${m.doc} claims "${m.claim}" but actual is "${m.actual}"`).join('\n');
    // the no-manifest wording is the one this command has always printed
    if (loaded.state === 'absent') throw new ExportError(`BOM.md drifts from the schematic; run \`copperhead check\` and resolve drift before ordering:\n${lines}`);
    throw new ExportError(`BOM.md drifts; edit ${manifestRel} (never BOM.md, which is its render), run \`copperhead parts render\`, and resolve any schematic drift \`copperhead check\` reports before ordering:\n${lines}`);
  }

  if (loaded.state === 'absent') {
    const bomPath = path.join(docsDir, 'BOM.md');
    return {
      rows: parseBom(await readFile(bomPath, 'utf8')),
      source: 'bom-md',
      manifestVersion: null,
      manifestSha256: null,
      parts: null,
      notes: [`NOTE: exported from BOM.md because there is no ${manifestRel}; run \`copperhead parts import\` to make the manifest the source of truth for parts`],
    };
  }

  const manifest = loaded.manifest;
  const report = checkPartData(manifest);
  if (report.errors.length) {
    throw new ExportError(`${manifestRel} has ${report.errors.length} part data error(s); fix them before ordering (--allow-incomplete does not skip these):\n${listed(report.errors)}`);
  }
  const notes = report.warnings.map((w) => `CHECK: ${w.detail}`);
  if (report.gaps.length) {
    if (!allowIncomplete) {
      throw new ExportError(
        `${manifestRel} is missing ${report.gaps.length} required field(s); fill them in, or re-run with --allow-incomplete to export with warnings:\n${listed(report.gaps)}`,
      );
    }
    for (const g of report.gaps) notes.push(`INCOMPLETE (--allow-incomplete): ${g.detail}`);
  }
  return { rows: manifestRows(manifest, report), source: 'manifest', manifestVersion: manifest.version, manifestSha256: manifest.sha256 ?? null, parts: report.records, notes };
}

const OUT_DIR = 'outputs';

export function outFileFor(supplier: Supplier): string {
  return path.join(OUT_DIR, `${supplier}-bom.csv`);
}

/**
 * Read BOM.md, refuse on drift, and write the supplier CSV to
 * outputs/<supplier>-bom.csv. Throws ExportError with an actionable message for
 * the caller to print and exit non-zero.
 */
export async function runExportBom(opts: ExportBomOptions): Promise<ExportBomResult> {
  const config = await loadConfig(opts.repoRoot);
  // Refuse loudly rather than let a drifted or wrong parts list become a wrong order.
  const src = await exportSource(opts.repoRoot, config.docs, config.schematic, opts.allowIncomplete ?? false);
  const rows = src.rows;
  const built = buildExport(rows, opts.supplier, {
    boards: opts.boards,
    spares: opts.spares,
    includeUnverified: opts.includeUnverified,
    ...((src.manifestVersion ?? 1) >= 2 ? { identity: PART_IDENTITY, partsFile: path.join(config.docs, MANIFEST_FILENAME) } : {}),
  });
  const result = { ...built, warnings: [...src.notes, ...built.warnings] };

  const outPath = outFileFor(opts.supplier);
  await mkdir(path.join(opts.repoRoot, OUT_DIR), { recursive: true });
  await writeFile(path.join(opts.repoRoot, outPath), result.csv, 'utf8');

  return { ...result, supplier: opts.supplier, outPath, source: src.source, manifestVersion: src.manifestVersion, manifestSha256: src.manifestSha256, parts: src.parts };
}

export interface CreateBom {
  /** The file written, or null when there was nothing to write it from or the data is wrong. */
  outPath: string | null;
  /** Wrong part data, or why the manifest does not parse, that kept the file from being written. */
  errors: string[];
  /** Why `errors` is non-empty: the manifest does not parse, or its part data is wrong. */
  reason?: 'invalid-manifest' | 'part-data';
  /** The manifest path under the configured docs directory, set whenever `errors` is non-empty. */
  manifestFile?: string;
}

/**
 * Deterministically emit the JLCPCB assembly BOM alongside the create stage-6
 * outputs (create-pipeline delta; design D7). Never throws: the pipeline's own
 * gates own drift and completeness. A repo with no manifest emits from BOM.md
 * (a no-op without one). A manifest that parses emits from the manifest, and
 * its gaps do not stop it; wrong part data does, and so does a manifest that
 * does not parse (never a silent fall back to BOM.md): an order file built
 * from either is worse than none, and one an earlier run left is removed so it
 * is not taken for this one. The caller prints the errors and does not fail.
 */
export async function emitCreateJlcpcbBom(repoRoot: string): Promise<CreateBom> {
  const config = await loadConfig(repoRoot);
  const bomPath = path.join(repoRoot, config.docs, 'BOM.md');
  const manifestFile = path.join(config.docs, MANIFEST_FILENAME);
  const loaded = await loadManifest(path.join(repoRoot, config.docs));
  let rows: BomRow[];
  const outPath = outFileFor('jlcpcb');
  const refuse = async (reason: 'invalid-manifest' | 'part-data', errors: string[]): Promise<CreateBom> => {
    await rm(path.join(repoRoot, outPath), { force: true });
    return { outPath: null, errors, reason, manifestFile };
  };
  if (loaded.state === 'invalid') {
    const findings = loaded.findings.map((f) => f.detail);
    return refuse('invalid-manifest', findings.length ? findings : ['not a valid parts manifest']);
  }
  if (loaded.state === 'ok') {
    const report = checkPartData(loaded.manifest);
    if (report.errors.length) return refuse('part-data', report.errors.map((e) => e.detail));
    rows = manifestRows(loaded.manifest, report);
  }
  else if (existsSync(bomPath)) rows = parseBom(await readFile(bomPath, 'utf8'));
  else return { outPath: null, errors: [] };
  const { csv } = buildExport(rows, 'jlcpcb', { boards: 1, spares: 10, includeUnverified: false, ...(loaded.state === 'ok' && loaded.manifest.version >= 2 ? { identity: PART_IDENTITY } : {}) });
  await mkdir(path.join(repoRoot, OUT_DIR), { recursive: true });
  await writeFile(path.join(repoRoot, outPath), csv, 'utf8');
  return { outPath, errors: [] };
}

/** Validate `--supplier`; throws ExportError listing the supported values. */
export function parseSupplier(value: string): Supplier {
  if (!isSupplier(value)) {
    throw new ExportError(`unknown supplier "${value}"; supported: ${SUPPLIERS.join(', ')}`);
  }
  return value;
}

/** Validate `--boards`: a positive integer. */
export function parseBoards(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new ExportError(`--boards must be a positive integer, got "${value}"`);
  }
  return n;
}

/** Validate `--spares`: a non-negative percentage. */
export function parseSpares(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new ExportError(`--spares must be a non-negative number, got "${value}"`);
  }
  return n;
}
