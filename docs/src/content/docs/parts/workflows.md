---
title: Working with parts
description: Start a parts file from a new board or an existing BOM.md, keep it up to date, order from it, and check it in CI.
sidebar:
  order: 2
---

## Starting point

| You have | Run |
| --- | --- |
| Just a brief for a new board | `copperhead create`. It writes the parts file for you. |
| A repo with a `docs/BOM.md` table, or a version 1 manifest | `copperhead parts import` |
| A version 2 `docs/parts.intent.json` already | Go straight to [Editing](#editing). |

## A new board

`copperhead create` writes `docs/parts.intent.json` while it picks parts (stage 3), then renders `BOM.md` from it.

If the agent writes something wrong, such as a rating with no unit, the draft goes back to it to fix. If it couldn't find something, such as a second source, the run keeps going and copperhead tells you what's still missing.

At the end, `create` writes `outputs/jlcpcb-bom.csv`, unless the parts file has an error. In that case it writes no order file and tells you why, because no file is better than a wrong one.

Once `create` finishes, run `copperhead parts check` to see what is left to fill in.

## An existing BOM.md

`parts import` turns your `BOM.md` table (or a version 1 manifest) into a version 2 parts file. Preview it first:

```bash
copperhead parts import --dry-run
```

This prints the file it would write and everything it couldn't fill in, without writing anything. When it looks right, run it for real:

```bash
copperhead parts import
```

```text
wrote docs/parts.intent.json (version 2, 6 part(s)) from docs/BOM.md and re-rendered docs/BOM.md
  previous file kept at .copperhead/backups/2026-12-17T06-08-25-735Z/BOM.md
2 thing(s) the import could not fill in:
  - row "C5-C8" was split into C5, C6, C7, C8, one entry each; the old DigiKey and Mouser files counted the row as 1 part per board, the new ones count 4
  - D1: "5V" in value "5V" could be voltage or forwardVoltage or zenerVoltage or standoff or breakdown or clamp; left for you to place
```

What you can rely on:

- **Your order doesn't change.** Before writing, the import builds every supplier file from the old table and from the new file, and stops if they differ. The few allowed differences are listed in its output, like the `C5-C8` row above. A row like that becomes one entry per part, so DigiKey and Mouser carts now count each part in it.
- **It doesn't guess.** `5V` on a diode could be several different ratings, so the import leaves it for you.
- **Rows without a part number are not marked verified.** If you add a part number to one later, check it and set `"verified": true` yourself.
- **A test point with no part number is a pad.** A `TP` row with no MPN, LCSC, DigiKey or Mouser number becomes `"noPart": true`, with nothing to buy, and the import says so. A `TP` row with any of those numbers stays a part and keeps them.
- **Rows with the same part number become one component.** If those rows disagree on the maker, the LCSC number or the value, the import stops and names them, since picking one would change your order.
- **You can undo it.** Every file it replaces is copied to `.copperhead/backups/`, which git ignores. It writes the new files together, so a failed write leaves your old ones in place. It won't overwrite an existing version 2 file unless you pass `--force`.

The imported file orders exactly what your table did, but it's usually not complete. Run `copperhead parts check` to see what's missing.

## Editing

Edit `docs/parts.intent.json`, never `docs/BOM.md`. Then:

```bash
copperhead parts check
copperhead parts render
git add docs/parts.intent.json docs/BOM.md
```

`BOM.md` is generated, and a hand edit there gets caught. The export refuses with `BOM.md drifts`, and `parts render` puts the table back, saving your edited copy under `.copperhead/backups/`.

### Errors as you type

Your editor can check the file while you type:

```bash
copperhead parts schema > docs/parts-intent.schema.json
```

Then add this as the first key in `docs/parts.intent.json`:

```json
"$schema": "./parts-intent.schema.json",
```

VS Code and other editors with JSON Schema support will flag unknown keys and wrong values, and suggest the allowed ones. The schema can't check units or missing data, so still run `parts check` before you commit.

## Ordering

```bash
copperhead export bom --supplier jlcpcb
copperhead export bom --supplier digikey --boards 10
copperhead export bom --supplier mouser --boards 10 --spares 20
```

```text
$ copperhead export bom --supplier digikey --boards 10
wrote outputs/digikey-bom.csv (4 part(s), 0 excluded)

$ cat outputs/digikey-bom.csv
Manufacturer Part Number,Manufacturer,Quantity,Customer Reference
CL10B104KB8NNNC,Samsung Electro-Mechanics,22,"C1,C2"
RC0603FR-0710KL,Yageo,22,"R1,R2"
```

The export refuses to run while:

- the parts file has an error,
- something is missing (unless you pass `--allow-incomplete`, which exports and prints one `INCOMPLETE` line per gap),
- `BOM.md` doesn't match the parts file,
- `copperhead check` reports that the parts file and the schematic disagree.

What ends up in the file:

- **Only verified parts, by default.** Set `"verified": true` on a component once you've checked its part number against the datasheet. Until then it shows as `(UNVERIFIED)` in `BOM.md` and is left out of the order. `--include-unverified` adds such parts anyway, with a warning for each.
- **No parts that aren't fitted.** An entry with `"dnp": true` keeps its data but isn't ordered. An entry with `"noPart": true`, like a mounting hole, has nothing to buy. An `"offBoard": true` part, like a battery with leads, goes in the DigiKey and Mouser carts but not in the JLCPCB assembly file.
- **Quantities are worked out for you.** DigiKey and Mouser get the parts per board × `--boards`, plus `--spares` percent (10 by default), rounded up. Passives always get at least 2 spares. The JLCPCB file has no quantity, because you enter the board count when you upload it.

## Keeping it in step with the schematic

`copperhead check` compares the parts file with your KiCad schematic, part by part. It never changes either file. It only reports where they disagree. It looks at:

- the reference designators, values and footprints,
- whether each part is fitted (`dnp` against KiCad's "Do not populate" and "Exclude from BOM"),
- the symbol's `MPN`, `Manufacturer` and `LCSC` fields, if the symbol has them,
- symbol pins against footprint pads,
- a transistor's `pinMap` against the symbol's pin names, which catches a swapped gate and source,
- a capacitor's stated `case` against its footprint size.

The pad check needs KiCad's footprint libraries. If they aren't installed (on a CI runner, for example), `check` says which parts it couldn't check instead of passing quietly:

```text
drift note: pads not checked: footprints from library Resistor_SMD not installed here (R1, R2)
```

## In CI

All three commands below run without a model or a network connection. Each exits with 1 when something needs fixing.

```bash
copperhead parts check                    # wrong or missing part data
copperhead check                          # ERC/DRC, and drift between docs and schematic
copperhead export bom --supplier jlcpcb   # proves an order file can be built
```

Add `--json` to `parts check` or `export bom` for machine-readable output. It includes `manifestSha256`, a hash of the parts file that stays the same when you reformat the JSON and changes when any value changes.

## Common tasks

**Add a second source.** Add it to `alternates`. Any rating you give it must be at least as good as the part's:

```json
"alternates": [{ "manufacturer": "Murata", "mpn": "GRM188R71H104KA93D", "specs": { "voltage": "50V", "dielectric": "X7R" } }]
```

**A part with no second source.** Say why, instead of listing an alternate:

```json
"singleSource": "no pin-compatible LDO qualified on this board yet"
```

An alternate from the same maker is just another series, so it doesn't count as a second source. The same part number from a different maker does.

**Use a different part in one place.** Add another component, and point that entry's `component` at it.

**A part that isn't fitted.** Set `"dnp": true` on the entry, and mark the symbol "Do not populate" in KiCad.

**An automotive or industrial board.** State the requirements once, at the top of the file:

```json
"requirements": { "tempRange": "-40°C..125°C", "qualifications": ["AEC-Q100-G1", "AEC-Q200-G1"], "rohs": true }
```

Every fitted part then needs a `tempRange` that covers it. AEC-Q100 applies to ICs, AEC-Q101 to diodes and transistors, and AEC-Q200 to passives. A better grade counts, so G0 meets G1.
