import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, sanitizeRouterConfig } from '../src/config.js';

/** add-autoroute-stage task 7.3: the `router` config block. */
describe('router config', () => {
  it('keeps well-formed keys and drops the rest', () => {
    expect(sanitizeRouterConfig({ engine: ' freerouting ', freeroutingJar: 'tools/fr.jar', threads: 2, maxPasses: 30, timeoutSec: 120.5 })).toEqual({
      engine: 'freerouting',
      freeroutingJar: 'tools/fr.jar',
      threads: 2,
      maxPasses: 30,
      timeoutSec: 120.5,
    });
    expect(sanitizeRouterConfig({ threads: 0, maxPasses: 1.5, timeoutSec: -1, engine: '' })).toBeUndefined();
    expect(sanitizeRouterConfig('freerouting')).toBeUndefined();
    expect(sanitizeRouterConfig(undefined)).toBeUndefined();
  });

  it('loadConfig carries the router block, and omits it when absent', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'copperhead-routercfg-'));
    try {
      await mkdir(path.join(repo, '.copperhead'));
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({ router: { freeroutingJar: 'fr.jar', threads: 'many' } }));
      expect((await loadConfig(repo)).router).toEqual({ freeroutingJar: 'fr.jar' });
      await writeFile(path.join(repo, '.copperhead', 'config.json'), JSON.stringify({}));
      expect(await loadConfig(repo)).not.toHaveProperty('router');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe('router defaults', () => {
  it('give the router 30 minutes: a stopped run loses its whole result (task 3.18)', async () => {
    const { ROUTER_DEFAULTS } = await import('../src/routing-engine/types.js');
    expect(ROUTER_DEFAULTS).toMatchObject({ threads: 1, maxPasses: 20, timeoutSec: 1800 });
  });
});
