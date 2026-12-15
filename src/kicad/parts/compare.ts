/**
 * The one comparator (change add-structured-part-specs, design D13): may a
 * substitute's value stand in for the original's? Pure, with every rule taken
 * from the registry. Three answers, never two: a value that is missing, or
 * measured under other conditions, is `unknown`, and unknown is not a match.
 *
 * Alternates are checked through it here; the supplier checker
 * (add-part-verification) feeds catalog values into the same function.
 */

import { bothSides, sameConditions, sameSpec, setMembers, type FieldSpec, type Rule, type SpecValue } from './categories.js';
import { sameQuantity } from './units.js';

export type Verdict = 'match' | 'mismatch' | 'unknown';

export interface Comparison {
  result: Verdict;
  /** Why it is not a match, as a clause ("16V is less than 25V"). Absent on a match. */
  reason?: string;
}

const MATCH: Comparison = { result: 'match' };
const mismatch = (reason: string): Comparison => ({ result: 'mismatch', reason });

/** A range covers another: both ends at or beyond the original's. */
export const covers = (outer: { min: number; max: number }, inner: { min: number; max: number }): boolean =>
  (outer.min <= inner.min || sameQuantity(outer.min, inner.min)) && (outer.max >= inner.max || sameQuantity(outer.max, inner.max));

export function compareSpec(field: Pick<FieldSpec, 'rule' | 'type'>, original: SpecValue | undefined, substitute: SpecValue | undefined): Comparison {
  if (!original || !substitute) return { result: 'unknown', reason: !substitute ? 'the substitute does not state it' : 'the part does not state it' };
  const a = original.raw.trim();
  const b = substitute.raw.trim();
  // two ratings under different test conditions are different measurements: neither agrees nor disagrees
  if (!sameConditions(original, substitute)) return { result: 'unknown', reason: `${b} and ${a} are under different conditions` };
  const rule: Rule = field.rule;
  if (typeof rule === 'object') {
    if (sameSpec(original, substitute) || (rule.substitutes[original.text] ?? []).includes(substitute.text)) return MATCH;
    return mismatch(`${substitute.text} may not replace ${original.text}`);
  }
  switch (rule) {
    case 'eq':
      return sameSpec(original, substitute) ? MATCH : mismatch(`${b} is not ${a}`);
    case 'atLeast':
    case 'atMost': {
      const x = original.value;
      const y = substitute.value;
      if (x === undefined || y === undefined) return { result: 'unknown', reason: 'it is not a number' };
      if (original.sides || substitute.sides) {
        // each way on its own: ±20% is tighter than +30/-10% upwards and looser downwards
        const [p, s] = [bothSides(original)!, bothSides(substitute)!];
        const fits = (of: number, by: number): boolean => sameQuantity(of, by) || (rule === 'atMost' ? by < of : by > of);
        return fits(p.plus, s.plus) && fits(p.minus, s.minus) ? MATCH : mismatch(`${b} reaches ${rule === 'atMost' ? 'further' : 'less far'} than ${a} on one side`);
      }
      if (sameQuantity(x, y)) return MATCH;
      if (rule === 'atLeast') return y > x ? MATCH : mismatch(`${b} is less than ${a}`);
      return y < x ? MATCH : mismatch(`${b} is more than ${a}`);
    }
    case 'contains': {
      if (original.range && substitute.range) return covers(substitute.range, original.range) ? MATCH : mismatch(`${b} does not cover ${a}`);
      const have = setMembers(substitute.text);
      const meets = (field.type.kind === 'text' && field.type.covers) || ((h: string, m: string): boolean => h === m);
      const lacking = setMembers(original.text).filter((m) => !have.some((h) => meets(h, m)));
      return lacking.length ? mismatch(`it lacks ${lacking.join(', ')}`) : MATCH;
    }
  }
}
