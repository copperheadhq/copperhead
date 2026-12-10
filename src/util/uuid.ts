import { createHash } from 'node:crypto';

/**
 * Deterministic ids shared by every writer that needs them: the schematic
 * emitter, board populate, and the routing engine's copper splice. It lives
 * here rather than in either engine so neither engine depends on the other's
 * public API (add-autoroute-stage design D0).
 */

/** Fixed namespace for copperhead-derived UUIDs (an arbitrary but constant v4). */
const COPPERHEAD_NAMESPACE = 'a1b2c3d4-0000-4000-8000-c0bbe4ead001';

/** RFC-4122 UUIDv5 (SHA-1, name-based). Same inputs, same UUID, any machine. */
export function uuidv5(name: string, namespace: string = COPPERHEAD_NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(Buffer.concat([ns, Buffer.from(name, 'utf8')])).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
