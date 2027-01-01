---
title: How it works
description: The design behind the parts file and the code that checks it, for anyone changing or extending it.
sidebar:
  order: 4
---

This page is for contributors. You don't need it to use the parts file. The full reasoning behind each decision is in the `add-structured-part-specs` OpenSpec change, planned in [#585](https://github.com/copperheadhq/copperhead/pull/585).

## Which file is the truth for what

| File | Holds | Who writes it |
| --- | --- | --- |
| The KiCad schematic | What is built: reference designators, values, footprints, "Do not populate", pins | You, in KiCad. copperhead only reads it here. |
| `docs/parts.intent.json` | What each part is: maker, part number, ratings, suppliers, alternates | You, `parts import`, or `create` |
| `docs/BOM.md` | A readable table | `parts render` only |
| `outputs/<supplier>-bom.csv` | The order | `export bom` |

Facts flow one way: from the parts file to `BOM.md` to the order. When the parts file and the schematic disagree, `copperhead check` reports both sides and changes neither. Nothing that can be counted is stored. Quantities come from the entries, and order lines are grouped when the file is exported.

## One table drives everything

`REGISTRY` in `src/kicad/parts/categories.ts` lists the 22 kinds of part. For each one it records:

- the reference designator prefixes that imply it (`R` is a resistor, `Q` a transistor),
- the ratings it has, the unit of each, and whether each is required,
- a field that changes what is required, such as a capacitor's `technology` (an `mlcc` needs a dielectric, an `aluminum` part needs ripple current and lifetime),
- how an alternate is compared on each rating: the same, at least, at most, covers the range, or a list of allowed upgrades (X7R may replace X5R),
- which AEC standard covers it.

The validator, the alternate comparison, the editor schema, the `create` prompt and the tables in [the field reference](/reference/parts-manifest/) all read this one table. No kind of part has its own code path, so adding a field is one line.

## The check

`parts check`, `export bom` and `create` all run the same steps:

1. **Parse.** Valid JSON, known keys, right types. If this fails, everything refuses.
2. **Join.** Each entry is matched to its component, and ratings already in the design are read from it: the primary rating from `value`, and a connector's pin count and pitch from its footprint name.
3. **Each component.** Every rating is read with its unit (in `units.ts`, which never guesses one), required fields are checked, and alternates are compared.
4. **Across components.** One part number is one component, one LCSC number is one component, and all entries of a component state the same value.
5. **Requirements.** Every fitted part is checked against the board's `tempRange`, `qualifications` and `rohs`.

What each command does with the results:

| Command | Stops on | Lets through |
| --- | --- | --- |
| `parts check` | errors and missing data | things to check |
| `export bom` | errors, and missing data unless `--allow-incomplete` | things to check |
| `create`, picking parts | errors | missing data (counted in the tool's notes), things to check |
| `create`, writing outputs | errors (writes no JLCPCB file, but the run continues) | missing data, things to check |

## Comparing an alternate

`compareSpec` in `compare.ts` answers one of three things: `match`, `mismatch` or `unknown`. A rating missing on either side, or two ratings measured under different conditions, give `unknown`, and `unknown` never counts as a pass. A `mismatch` on any rating an alternate states is an error.

The planned web checker will feed distributor data into this same function, so a supplier's data and a stated alternate are judged by the same rules.

## Makers and part numbers

- Maker names go through an alias table in `manufacturers.ts`, so `TI` is Texas Instruments and `Fairchild` is onsemi. A maker that isn't in the table is kept as written, never rejected.
- Part numbers are compared after removing spaces and ignoring case. `O` and `0` are not treated as the same character, because real part numbers use both. Two part numbers that differ only in those characters give a warning instead.

## Where the code lives

All in `src/kicad/parts/` unless noted.

| File | What it does |
| --- | --- |
| `manifest.ts` | Types, parsing the JSON shape, joining entries to components, key order |
| `categories.ts` | The registry, reading each field, inferring the kind of part from the reference designator |
| `units.ts` | Reading one rating with its unit, range or tolerance |
| `data.ts` | The checks: errors, missing data, warnings, cross-component rules |
| `compare.ts` | The three-answer alternate comparison |
| `manufacturers.ts` | Maker aliases and part number keys |
| `agree.ts` | The parts file against the schematic |
| `render.ts` | Writing `BOM.md` |
| `rows.ts` | Turning entries into rows for the export |
| `import.ts` | `parts import`, including the check that the order didn't change |
| `schema.ts` | The JSON Schema and the docs tables |
| `canonical.ts` | The canonical JSON form and its SHA-256 |
| `src/kicad/bom-export.ts` | Building the supplier CSV files |
| `src/commands/parts.ts`, `src/commands/export.ts` | The CLI commands |

None of this code calls a model or the network, and none of it writes a KiCad file. Keep it that way: `check`, `export` and `parts` must never import from `src/agent/`.

## Extending it

After any change, run `npm run build` and `npm test`. If you change the registry, also run `npm run gen:parts`. It regenerates `schemas/parts-intent.v2.schema.json` and the tables in the field reference, and the tests fail if you forget.

**Add a rating to a kind of part.** Add an `f(...)` row to that category in `REGISTRY`, under `required` or `optional`. If only some kinds need it, add it to a `when` row. Give it a real example value, because the tests use it. The registry-wide tests in `test/parts-categories.test.ts` pick up the new row on their own. Add a case for its comparison rule in `test/parts-compare.test.ts`.

**Add a kind of part.** Add it to `CATEGORIES` and `REGISTRY`. Only give it a reference designator prefix if that prefix is certain.

**Add an allowed upgrade.** Give the field a `substitutes` rule listing, for each value, what may replace it. Test one allowed and one refused direction.

**Add a maker alias.** Add it to `MAKERS` in `manufacturers.ts`, and a case to `test/parts-makers.test.ts`. Don't merge makers that sell different parts under one part number, such as Nexperia and NXP.

**Add a supplier.** A supplier the file can name goes in `SUPPLIER_IDS` in `manifest.ts`. A new order file format needs an emitter in `bom-export.ts` and golden cases in `test/bom-export.test.ts`. `parts import` checks every emitter automatically.

A few rules to keep:

- No special case for one kind of part. Put it in the registry.
- A missing value is never a match.
- Version 1 files must keep rendering and exporting exactly as before.
- Don't store anything that can be counted or derived, such as quantities or pad counts.

## How it's tested

The tests are in `test/parts-*.test.ts`, plus `drift`, `bom-export`, `bom-table` and `draft-bom-tool`. All of them run offline. Run them with:

```bash
npx vitest run test/parts-*.test.ts test/drift.test.ts test/bom-export.test.ts test/bom-table.test.ts
```

A few kinds of test do most of the work:

- **Loops over the registry.** For every kind of every category, a complete part is clean, removing each required field gives exactly one missing-data result, and each unreadable value gives exactly one error. A new category is tested without writing a new test.
- **Order preservation.** A set of real-world `BOM.md` files is imported, and every supplier file must come out the same as before.
- **Round trip.** Render the parts file to `BOM.md`, read the table back, and require the same order files from both.
- **Schema against validator.** Every file the validator accepts must also pass the generated JSON Schema.
- **Fuzzing.** Thousands of random strings go through the unit reader, which must never crash or return a range that runs backwards.
- **No network.** `fetch` is replaced with one that throws, and the export still runs.
