# Pack measured schematic groups

## Why

On the TPS5430 board in [#470](https://github.com/copperheadhq/copperhead/issues/470), a small group can use space beneath another group while its taller neighbour continues down the page. Estimated cells and complete rows or columns can miss that fit.

## What Changes

- Try the actual group bounds on smaller sheets and on a sheet that would overflow.
- Move each group with all its drawn content, preserving the specified paper, group order and clearances.
- Report when packing succeeds and retain the existing retry path when it fails.

## Capabilities

### Modified Capabilities

- `schematic-drafting-engine` gains a deterministic page fitting pass for finished groups.

## Impact

Only flat schematic placement and its report change. No new dependencies, intent fields or routing rules are needed.
