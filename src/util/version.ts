/**
 * The tool's name and version, read from package.json (the single source of
 * truth, as in src/cli.ts). Its own module so offline readers (the evidence
 * store, the verification record) can stamp the version without importing the
 * egress module.
 */
import { createRequire } from 'node:module';

export const TOOL_NAME = 'copperhead';
export const TOOL_VERSION: string = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;
