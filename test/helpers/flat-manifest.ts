import { COMPONENT_KEYS } from '../../src/kicad/parts/manifest.js';

type Obj = Record<string, unknown>;

/**
 * A version 2 manifest from entries that carry their part data themselves,
 * which is shorter to write in a test: the data moves to a component, one for
 * each distinct set of it. Two entries that differ in any part field get two
 * components, so a test of contradicting data still contradicts. Anything
 * that is not such a manifest comes back as it was.
 */
export function flat<T>(manifest: T): T {
  const m = manifest as Obj;
  if (!m || typeof m !== 'object' || m.version !== 2 || !Array.isArray(m.parts) || m.components !== undefined) return manifest;
  const components: Obj = {};
  const idOf = new Map<string, string>();
  const parts = (m.parts as unknown[]).map((p) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
    const isPart = (k: string): boolean => (COMPONENT_KEYS as readonly string[]).includes(k);
    const { ref, component, ...rest } = p as Obj;
    const data = Object.fromEntries(Object.entries(rest).filter(([k]) => isPart(k)));
    const place = Object.fromEntries(Object.entries(rest).filter(([k]) => !isPart(k)));
    const head = ref === undefined ? {} : { ref };
    if (component !== undefined || (rest.noPart === true && !Object.keys(data).length)) return { ...head, ...(component === undefined ? {} : { component }), ...place };
    const key = Object.keys(data).length ? JSON.stringify(data) : `ref ${String(ref)}`;
    let id = idOf.get(key);
    if (id === undefined) {
      id = typeof data.mpn === 'string' && data.mpn.trim() && !Object.hasOwn(components, data.mpn) ? data.mpn : String(ref).trim();
      idOf.set(key, id);
      components[id] = data;
    }
    return { ...head, component: id, ...place };
  });
  return { ...m, components, parts } as T;
}

/** `JSON.stringify`, with the entries' part data moved to components. */
export const flatJson = (manifest: unknown): string => JSON.stringify(flat(manifest));
