---
title: Parts and the BOM
description: How copperhead keeps your parts list in one checked file, docs/parts.intent.json, and orders from it.
sidebar:
  order: 1
---

Every part on your board lives in one file, `docs/parts.intent.json`. For each part it records the maker, the exact part number, the ratings, where to buy it and what can replace it. copperhead builds everything else from that file:

- `docs/BOM.md`, the table people read. You don't edit it by hand.
- The order files for JLCPCB, DigiKey and Mouser, written by `copperhead export bom`.

Before anything is ordered, copperhead checks the file. It looks for ratings without units, missing data, alternates that are worse than the part they replace, and disagreements with your schematic.

None of these commands call a model or the network, so you can run all of them in CI.

## Why a JSON file and not a table

A table is easy to read but hard to check. If a cell says `25`, is that 25 V? If a capacitor's voltage is missing, did someone forget it, or does it not matter? If two rows use the same part number with different values, which one gets ordered?

In the JSON file each fact has its own field and its unit, so copperhead can answer those questions and stop a bad order before it reaches the supplier.

## A small example

```json
{
  "version": 2,
  "components": {
    "RC0603FR-0710KL": {
      "category": "resistor",
      "manufacturer": "Yageo",
      "mpn": "RC0603FR-0710KL",
      "suppliers": [{ "supplier": "lcsc", "partNumber": "C98220" }],
      "alternates": [{ "manufacturer": "Vishay", "mpn": "CRCW060310K0FKEA" }],
      "specs": { "type": "general", "tolerance": "±1%", "power": "0.1W", "composition": "thick" },
      "verified": true
    }
  },
  "parts": [
    { "ref": "R1", "component": "RC0603FR-0710KL", "value": "10k", "package": "0603", "group": "LED" },
    { "ref": "R2", "component": "RC0603FR-0710KL", "value": "10k", "package": "0603", "group": "LED" }
  ]
}
```

The file has two lists:

- `components` describes each part once.
- `parts` has one entry per reference designator, saying which component goes there.

R1 and R2 use the same resistor, so if you change the part, both follow. There is no quantity field, because copperhead counts the entries. The resistance isn't in `specs` either, because it's already in `value`, the same text your schematic shows.

## The day-to-day loop

```bash
# edit docs/parts.intent.json
copperhead parts check     # what is wrong or missing
copperhead parts render    # update docs/BOM.md
copperhead export bom --supplier jlcpcb
```

`parts check` sorts what it finds into three kinds:

- **Errors** are wrong data, such as `"voltage": "50"` with no unit. The export always refuses.
- **Missing data** is a field the part needs that isn't there yet. The export refuses unless you pass `--allow-incomplete`.
- **Things to check** might be fine but are worth a look. They never block anything.

The split is deliberate. While you're still designing, missing data is normal. Wrong data never is.

## Where to go next

- [Working with parts](/parts/workflows/): start from a new board or an existing `BOM.md`, then edit, order and run it in CI.
- [Fixing check results](/parts/checks/): what each message means and how to write ratings.
- [The parts manifest](/reference/parts-manifest/): every field, and what each kind of part needs.
- [How it works](/parts/how-it-works/): the design and the code, for contributors.

If your repo has only a `BOM.md`, or an older version 1 manifest, nothing changes until you run `copperhead parts import`. Your order files stay exactly as they were.
