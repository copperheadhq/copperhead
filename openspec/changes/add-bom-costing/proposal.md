# Add a standalone component price checker

[Full implementation plan](implementation-plan.md)

## Why

An engineer needs a parts-cost estimate when Copperhead creates a BOM and a way to steer part selection toward a budget while choices are still reversible. Both workflows can use the same checker. It should also work on a supplied BOM outside a Copperhead or KiCad project.

## What changes

- Add a pure checker that accepts normalized demand and sourced price observations. Report rough USD component costs, quantities, coverage and citations. Show a range when several comparable complete estimates exist and a point estimate when only one exists.
- Provide a standalone local-file command, tentatively `copperhead price estimate --bom <file> --offers <file>`. Start with synthetic and user-supplied observations. Add approved supplier acquisition separately.
- Call the checker after part selection produces a validated BOM and before schematic generation. Translate #641's manifest into the same input as the standalone command.
- Collect an optional USD parts budget at the start of `create`. Compare valid part-selection candidates and surface decisions the engineer needs to make.

## Scope

The estimate covers components for an in-house build. It excludes fabrication, assembly, shipping, taxes, duties and currency conversion. The standalone checker, supplier sources, BOM hook and budget-driven selection are separately reviewable increments.

## Capabilities

### New capabilities

- `bom-costing` covers supplied demand, cited estimates and coverage, BOM-time reporting, and an optional early budget.

## Impact

The checker has no KiCad, BOM exporter, verification, provider or agent dependencies. Source adapters, BOM conversion and budget orchestration call it. Cost results stay advisory and outside verification records and the offline `check` and `export bom` paths. [Design](design.md) · [Implementation sequence](tasks.md) · [Original discussion](https://github.com/copperheadhq/copperhead/pull/585#issuecomment-7797932344) · [BOM work in #641](https://github.com/copperheadhq/copperhead/pull/641)
