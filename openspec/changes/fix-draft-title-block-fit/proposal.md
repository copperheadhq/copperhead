## Why

The TPS5430 design in #470 can overflow its pinned A4 sheet after the drawn group boxes grow into the title block. Retrying with a narrower frame discards space the groups could use beside the title block.

## What Changes

- On pinned paper, try moving the drawn groups together when centering would put a box or its text over the title block.
- Reserve space on the affected axis when a pinned draft still overflows and needs re-tiling.

## Capabilities

### Modified Capabilities

- `schematic-drafting-engine` uses available space beside the title block on tightly packed sheets.

## Impact

Updates the final placement and re-tiling in `src/kicad/draft/engine.ts`, the layout tests, and SPEC.md AC-16.47 and AC-16.50.
