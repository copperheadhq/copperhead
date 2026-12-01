/**
 * The schematic engine's public API.
 *
 * Code outside src/schematic-engine/ imports only from this file. The engine turns a
 * netlist intent (schematic.intent.json) into a KiCad schematic: deterministic, LLM-free
 * and network-free. Tests may import the modules behind it directly.
 */
export { defaultIntentPath, draftSchematic, draftSchematicToText, formatSchematicDraftReport } from './draft.js';
export { looksLikeDescription, unitPlacementFinding } from './ir.js';
export { SymbolResolutionError, SymbolSource } from './symsource.js';
export type { ResolvedSymbol } from './symsource.js';
export { uuidv5 } from './emit.js';
