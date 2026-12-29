import path from 'node:path';
import { libraryCache } from '../kicad/cache.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { runErc, runDrc } from '../kicad/cli.js';
import { formatViolations, type CheckReport } from '../kicad/report.js';
import { checkDrift, emptySchematicWarning, type DriftMismatch } from '../memory/drift.js';
import { manifestDrift } from '../kicad/parts/render.js';
import { loadConstraints, checkForbiddenPins, type ConstraintViolation } from '../memory/constraints.js';
import { pinNets, readSheetGeometry } from '../kicad/sexp.js';
import { scoreFromGeometry, type ScoreReport } from '../kicad/score.js';
import { checkLegibility, formatLegibility, LEGIBILITY_FAMILIES, type LegibilityFinding } from '../kicad/legibility.js';
import { openspecValidate } from '../openspec/cli.js';
import { staleFills, unfilledZones } from '../kicad/zones.js';
import { loadManifest } from '../kicad/parts/resolve.js';
import { readVerificationGates, type PartGate } from '../research/gates.js';
import { systemNow } from '../research/clock.js';
import { RecordFileError } from '../research/record.js';

/**
 * `copperhead check` (alias `verify`): deterministic, zero LLM calls, CI-safe
 * (AC-2). This module must never import a provider.
 */
/**
 * Pour fills on the board (change refill-zone-fills): read-only findings that
 * never change the exit code, which DRC already decides.
 */
export interface FillFindings {
  /** DRC failed and a refill clears some of its findings (design D8). */
  stale: boolean;
  /** How many DRC findings a refill clears. */
  staleAccountsFor: number;
  /** The pours a refill changes, when the fills are stale. */
  staleZones: string[];
  /**
   * Pours (zones KiCad fills, on any layer) with an outline, no fill data and no
   * fill flag: KiCad marks a pour it filled to nothing as filled.
   */
  unfilled: string[];
  /**
   * Why the fills could not be checked: refill unavailable, a board that stores
   * teardrops as zones, a failed refresh, or, with `unfilled` left empty, a
   * board copperhead's reader rejects.
   */
  notChecked?: string;
}

export interface CheckResult {
  ok: boolean;
  erc: { ok: boolean; violations: number } | null;
  drc: { ok: boolean; violations: number; unrouted: number; intrinsic: number; fills: FillFindings } | null;
  /** The configured PCB path when the file is missing. */
  boardMissing: string | null;
  drift: { ok: boolean; mismatches: DriftMismatch[]; warning?: string; notes?: string[] };
  openspec: { ok: boolean; detail: string } | null;
  constraints: { ok: boolean; violations: ConstraintViolation[] };
  /**
   * Advisory at every severity (design C6): findings inform, the exit code
   * never depends on them, so existing repos gain information, not failures.
   * Always present — all families skipped when no schematic is configured.
   */
  /**
   * The committed verification record, read offline (add-part-verification
   * D11, D22); null when the repo has none. Errors fail the check: a current
   * CONFLICT, a hand-edited verdict or stored status. Web mismatches, stale
   * and old records are warnings.
   */
  verification: VerificationCheck | null;
  legibility: {
    findings: LegibilityFinding[];
    counts: { error: number; advisory: number };
    skipped: { family: string; reason: string }[];
    disabled: string[];
    suppressed: { family: string; sheet: string; count: number }[];
    /** Advisory quantitative score; null when no schematic is configured. */
    score: ScoreReport | null;
  };
}

export interface VerificationCheck {
  ok: boolean;
  recordPath: string;
  sha256: string | null;
  parts: PartGate[];
  errors: string[];
  warnings: string[];
  notes: string[];
  /** Indexes of acceptances that cover no current mismatch (reported, kept). */
  lapsed: number[];
}

export interface CheckOptions {
  /** The clock, for the old-record warning; the wall clock by default. */
  now?: () => number;
}

/**
 * The verification record against the manifest, offline. Silent (null) when
 * there is no record file; a record file beside no version 2 manifest is a
 * warning, since there is nothing to check it against.
 */
export async function checkVerification(repoRoot: string, docs: string, now: number): Promise<VerificationCheck | null> {
  const loaded = await loadManifest(path.join(repoRoot, docs));
  const rel = path.join(docs, 'parts.verification.json');
  if (!existsSync(path.join(repoRoot, rel))) return null;
  if (loaded.state !== 'ok' || loaded.manifest.version < 2) {
    return { ok: true, recordPath: rel, sha256: null, parts: [], errors: [], warnings: [`${rel} is present but there is no valid version 2 parts manifest to check it against`], notes: [], lapsed: [] };
  }
  try {
    const g = (await readVerificationGates(repoRoot, docs, loaded.manifest, now))!;
    return { ok: g.errors.length === 0, recordPath: g.recordPath, sha256: g.sha256, parts: g.parts, errors: g.errors, warnings: g.warnings, notes: g.notes, lapsed: g.lapsed };
  } catch (err) {
    if (!(err instanceof RecordFileError)) throw err;
    return { ok: false, recordPath: rel, sha256: null, parts: [], errors: [err.message], warnings: [], notes: [], lapsed: [] };
  }
}

export async function runCheck(repoRoot: string, log: (s: string) => void, opts: CheckOptions = {}): Promise<CheckResult> {
  const config = await loadConfig(repoRoot);
  libraryCache.attach(repoRoot);
  let erc: CheckReport | null = null;
  let drc: CheckReport | null = null;
  let fills: FillFindings | null = null;

  if (config.schematic && existsSync(path.join(repoRoot, config.schematic))) {
    erc = await runErc(path.join(repoRoot, config.schematic));
    log(erc.ok ? 'ERC ✓' : formatViolations(erc));
  } else {
    log('ERC skipped (no schematic configured; run copperhead init)');
  }

  const boardPath = config.board ? path.join(repoRoot, config.board) : null;
  const boardUsable = boardPath !== null && existsSync(boardPath);
  const boardMissing = config.board && !boardUsable ? config.board : null;
  if (boardUsable) {
    drc = await runDrc(boardPath);
    log(drc.ok && !drc.intrinsic?.length ? `DRC ✓${drc.unrouted ? ` (${drc.unrouted} unrouted)` : ''}` : formatViolations(drc));
    fills = await checkFills(boardPath, drc, log);
  } else if (boardMissing) {
    log(`DRC skipped: board configured at ${boardMissing} but the file is missing`);
  } else {
    log('DRC skipped (no board configured)');
  }

  let drift: DriftMismatch[] = [];
  let driftWarning: string | null = null;
  const driftNotes: string[] = [];
  if (config.schematic && existsSync(path.join(repoRoot, config.schematic))) {
    drift = await checkDrift(repoRoot, config.docs, config.schematic, { notes: driftNotes });
    log(drift.length === 0 ? 'drift ✓' : drift.map((m) => `drift: ${m.doc} claims "${m.claim}" but actual is "${m.actual}"`).join('\n'));
    for (const n of driftNotes) log(`drift note: ${n}`);
    // Informational, never a failure: the zero-symbol drift exemption is for
    // bootstrap, but an established repo that lost its schematic content
    // deserves a visible note rather than a silent green.
    driftWarning = await emptySchematicWarning(repoRoot, config.docs, config.schematic);
    if (driftWarning) log(`drift warning: ${driftWarning}`);
  } else {
    // The parts manifest is the one doc check that needs no schematic: a
    // docs-only repo (a create run before stage 4) still reports a manifest
    // that does not parse, or a BOM.md that is not its render. Silent when
    // there is no manifest, as before.
    drift = await manifestDrift(path.join(repoRoot, config.docs));
    if (drift.length) log(drift.map((m) => `drift: ${m.doc} claims "${m.claim}" but actual is "${m.actual}"`).join('\n'));
  }

  const verification = await checkVerification(repoRoot, config.docs, (opts.now ?? systemNow)());
  if (verification) {
    for (const e of verification.errors) log(`verification: ${e}`);
    for (const w of verification.warnings) log(`verification warning: ${w}`);
    for (const n of verification.notes) log(`verification note: ${n}`);
    if (verification.ok) {
      const count = (s: string) => verification.parts.filter((p) => p.state === 'current' && p.status === s).length;
      const stale = verification.parts.filter((p) => p.state === 'stale').length;
      log(`verification ✓ (${verification.parts.length} part(s): ${count('VERIFIED')} VERIFIED, ${count('UNCONFIRMED')} UNCONFIRMED${stale ? `, ${stale} stale` : ''})`);
    }
  }

  let openspec: { ok: boolean; detail: string } | null = null;
  if (existsSync(path.join(repoRoot, 'openspec', 'config.yaml'))) {
    const res = await openspecValidate(repoRoot);
    openspec = { ok: res.ok, detail: res.output };
    log(res.ok ? 'openspec ✓' : `openspec: ${res.output}`);
  }

  let legibility: CheckResult['legibility'];
  if (config.schematic && existsSync(path.join(repoRoot, config.schematic))) {
    const report = await checkLegibility(path.join(repoRoot, config.schematic), {
      docsDir: path.join(repoRoot, config.docs),
      ...(config.legibility ? { config: config.legibility } : {}),
    });
    const score = scoreFromGeometry(
      await readSheetGeometry(path.join(repoRoot, config.schematic)),
      report,
      config.legibility,
    );
    legibility = {
      findings: report.findings,
      counts: report.counts,
      skipped: report.skipped,
      disabled: report.disabled,
      suppressed: report.suppressed,
      score,
    };
    log(formatLegibility(report));
    log(`legibility score: ${score.composite}/100${score.cap ? ` (capped: ${score.cap.reason})` : ''}`);
  } else {
    legibility = {
      findings: [],
      counts: { error: 0, advisory: 0 },
      skipped: LEGIBILITY_FAMILIES.map((family) => ({ family, reason: 'no schematic configured' })),
      disabled: [],
      suppressed: [],
      score: null,
    };
    log('legibility skipped (no schematic configured)');
  }

  let constraintViolations: ConstraintViolation[] = [];
  if (config.schematic && existsSync(path.join(repoRoot, config.schematic))) {
    const registry = await loadConstraints(repoRoot);
    const pins = await pinNets(path.join(repoRoot, config.schematic));
    constraintViolations = checkForbiddenPins(registry, pins);
    if (Object.keys(registry).length) {
      log(
        constraintViolations.length === 0
          ? 'constraints ✓'
          : constraintViolations.map((v) => `constraint ${v.key}: ${v.description} (source: ${v.source})`).join('\n'),
      );
    }
  }

  const ok =
    (erc?.ok ?? true) &&
    boardMissing === null &&
    (drc?.ok ?? true) &&
    drift.length === 0 &&
    (openspec?.ok ?? true) &&
    constraintViolations.length === 0 &&
    (verification?.ok ?? true);

  return {
    ok,
    erc: erc ? { ok: erc.ok, violations: erc.violations.length } : null,
    drc:
      drc && fills
        ? { ok: drc.ok, violations: drc.violations.length, unrouted: drc.unrouted ?? 0, intrinsic: drc.intrinsic?.length ?? 0, fills }
        : null,
    boardMissing,
    drift: { ok: drift.length === 0, mismatches: drift, ...(driftWarning ? { warning: driftWarning } : {}), ...(driftNotes.length ? { notes: driftNotes } : {}) },
    openspec,
    constraints: { ok: constraintViolations.length === 0, violations: constraintViolations },
    verification,
    legibility,
  };
}

/**
 * Pour fills, read-only (refill-zone-fills): pours with no fill are read from
 * the text; when DRC failed, a refilled scratch copy decides whether stale
 * fills cause some of its findings. Never writes the board, and runs no
 * kicad-cli for a board without pours or with a passing DRC.
 */
async function checkFills(boardPath: string, drc: CheckReport, log: (s: string) => void): Promise<FillFindings> {
  const text = await readFile(boardPath, 'utf8');
  const out: FillFindings = { stale: false, staleAccountsFor: 0, staleZones: [], unfilled: [] };
  try {
    out.unfilled = unfilledZones(text).map((z) => z.label);
  } catch (err) {
    // KiCad ran the DRC, so a board copperhead's reader rejects is reported, not fatal
    out.notChecked = (err as Error).message;
    log(`fills: pour fills were not checked: ${out.notChecked}`);
    return out;
  }
  if (out.unfilled.length) {
    log(`fills: ${out.unfilled.length} pour(s) have no fill, so they add nothing to the board yet: ${out.unfilled.join('; ')}`);
  }
  if (drc.ok) return out;
  try {
    const found = await staleFills(boardPath, drc, text);
    if (found.stale) {
      out.stale = true;
      out.staleAccountsFor = found.accountsFor;
      out.staleZones = found.zones;
      log(
        `fills: the pour fills are stale: with fresh fills, ${found.accountsFor} of the DRC findings clear (${found.zones.join('; ')}). ` +
          'Refill zones in KiCad (press B) and save, or let a copperhead run refill them.',
      );
    }
  } catch (err) {
    out.notChecked = (err as Error).message;
    log(`fills: stale pour fills were not checked: ${out.notChecked}`);
  }
  return out;
}
