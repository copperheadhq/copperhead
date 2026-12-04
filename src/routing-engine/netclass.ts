/**
 * Layout budgets against net classes (add-autoroute-stage, design D8).
 *
 * A track-width or clearance constraint recorded with `nets` is honoured by
 * the router only through the net class those nets are in: KiCad exports
 * each class as a DSN `(class … (rule (width) (clearance)))`. So before the
 * router runs, every such net's class in the project `.kicad_pro` must meet
 * the constraint's `min`. This reads the project file; it never writes it.
 */
import type { ConstraintRegistry } from '../memory/constraints.js';

export interface NetClassGap {
  constraint: string;
  kind: 'track-width' | 'clearance';
  min: number;
  net: string;
  netClass: string;
  /** The class's value in mm, or null when the class does not define one. */
  actual: number | null;
}

interface NetClassDef {
  name: string;
  track_width?: number | null;
  clearance?: number | null;
}

interface NetSettings {
  classes?: NetClassDef[];
  netclass_assignments?: Record<string, string | string[]> | null;
  netclass_patterns?: { netclass: string; pattern: string }[] | null;
}

/** KiCad's wildcard match: `*` any run, `?` one character, whole name, case-sensitive. */
export function wildcardMatch(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return re.test(name);
}

/** The net class KiCad puts `net` in: an explicit assignment, else the first matching pattern, else Default. */
export function netClassOf(settings: NetSettings, net: string): string {
  const assigned = settings.netclass_assignments?.[net];
  if (assigned) return Array.isArray(assigned) ? assigned[0]! : assigned;
  for (const p of settings.netclass_patterns ?? []) if (wildcardMatch(p.pattern, net)) return p.netclass;
  return 'Default';
}

/**
 * Every (constraint, net) whose net class does not meet the constraint, in
 * registry order. Empty when every layout constraint is met. A class with no
 * value of its own inherits Default's, as KiCad does.
 */
export function netClassGaps(project: string | object, constraints: ConstraintRegistry): NetClassGap[] {
  const parsed = (typeof project === 'string' ? JSON.parse(project) : project) as { net_settings?: NetSettings };
  const settings = parsed.net_settings ?? {};
  const classes = new Map((settings.classes ?? []).map((c) => [c.name, c]));
  const value = (cls: string, field: 'track_width' | 'clearance'): number | null => {
    const own = classes.get(cls)?.[field];
    if (typeof own === 'number') return own;
    const dflt = classes.get('Default')?.[field];
    return typeof dflt === 'number' ? dflt : null;
  };
  const gaps: NetClassGap[] = [];
  for (const [key, c] of Object.entries(constraints)) {
    if (!c.kind || !c.nets?.length || c.min === undefined) continue;
    const field = c.kind === 'track-width' ? 'track_width' : 'clearance';
    for (const net of c.nets) {
      const netClass = netClassOf(settings, net);
      const actual = value(netClass, field);
      if (actual === null || actual + 1e-9 < c.min) gaps.push({ constraint: key, kind: c.kind, min: c.min, net, netClass, actual });
    }
  }
  return gaps;
}

/** One line per gap, for an attempt's failure cause and the stage prompt. */
export function formatNetClassGaps(gaps: NetClassGap[]): string {
  return gaps
    .map(
      (g) =>
        `${g.constraint}: net ${g.net} is in net class ${g.netClass}, whose ${g.kind === 'track-width' ? 'track width' : 'clearance'} is ` +
        `${g.actual === null ? 'not set' : `${g.actual} mm`}; it must be at least ${g.min} mm`,
    )
    .join('\n');
}
