/**
 * `copperhead parts verify`: the human-readable report of a verification run
 * (add-part-verification D1, D22, D23). The run itself is
 * src/research/verify.ts; this file only formats it.
 *
 * Kept apart from commands/parts.ts on purpose: the other `parts` commands
 * are offline paths, and the reachability test bans them from reaching
 * network code, which `verify` does.
 */
import type { VerifiedPart, VerifyResult, WebProofLine } from '../research/verify.js';

const who = (p: VerifiedPart): string => {
  const refs = p.refs.length > 6 ? `${p.refs.slice(0, 6).join(', ')}, … (${p.refs.length} refs)` : p.refs.join(', ');
  const name = p.alternate !== undefined ? `${p.component}, alternate ${p.alternate}` : p.component;
  return `${refs} [${name}]`;
};

function proofLine(w: WebProofLine): string {
  const tag = w.result === 'match' ? 'match   ' : w.result === 'mismatch' ? 'MISMATCH' : 'unknown ';
  const where = w.url ? ` ${w.url}` : '';
  const said = w.quote !== undefined ? `\n        "${w.quote}"` : '';
  const why = w.result === 'match' ? '' : ` (${[w.reason, w.detail].filter(Boolean).join(': ')})`;
  const acc = w.accepted ? ' [accepted]' : '';
  return `    ${tag} ${w.field}${where}${why}${acc}${said}`;
}

/** The report lines for one run. */
export function formatVerifyReport(res: VerifyResult): string[] {
  const lines: string[] = [];
  const checked = res.parts.filter((p) => !p.skipped);
  lines.push(
    res.offline
      ? `replayed ${checked.length} record(s) from the local evidence store (no network, no LLM)`
      : `checked ${checked.length} part(s) on the web${res.finder ? ` (finder: ${res.finder.provider}, ${res.finder.model})` : ''}${res.asOf ? `, as of ${res.asOf}` : ''}`,
  );
  for (const p of res.parts) {
    if (p.skipped === 'quota') {
      lines.push(`  ${who(p)}: not searched this run (--web-limit reached); UNCONFIRMED (quota), a later run continues`);
      continue;
    }
    if (p.skipped === 'verified') {
      lines.push(`  ${who(p)}: ${p.status} by a supplier source; not searched`);
      continue;
    }
    if (p.skipped === 'no-record') {
      lines.push(`  ${who(p)}: no record to replay`);
      continue;
    }
    if (p.skipped === 'stale') {
      lines.push(`  ${who(p)}: record is stale; not replayed`);
      for (const n of p.notes) lines.push(`    note: ${n}`);
      continue;
    }
    const web = p.web ? `, web ${p.web}` : '';
    lines.push(`  ${who(p)}: ${p.status}${p.reasons.length ? ` (${p.reasons.join(', ')})` : ''}${web}`);
    for (const w of p.webProofs) lines.push(proofLine(w));
    for (const n of p.notes) lines.push(`    note: ${n}`);
  }
  if (res.parts.some((p) => p.web)) {
    lines.push('web results are advisory: a WEB-MATCH never verifies a part, a WEB-MISMATCH stops the order until a person looks');
  }
  for (const u of res.unverifiable) lines.push(`  ${u.ref}: not verifiable (${u.reason})`);
  for (const n of res.notes) lines.push(`note: ${n}`);
  lines.push(res.written ? `wrote ${res.recordPath}` : `${res.recordPath} unchanged${res.parts.length && !res.written ? ' (--dry-run or nothing checked)' : ''}`);
  return lines;
}
