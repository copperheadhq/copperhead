---
title: Fixing check results
description: What copperhead parts check reports, how to write ratings it can read, and how to fix the most common messages.
sidebar:
  order: 3
---

`copperhead parts check` exits with 0 when the parts file is ready to order, and with 1 when something must be fixed first. Each message starts with the reference designators it applies to. If many parts share one component, such as forty decoupling capacitors, you get one message for all of them, not forty.

```text
$ copperhead parts check
1 part data error(s) (block the export):
  - C1, C2 (component "CL10B104KB8NNNC"): specs.voltage: "50" has no unit; write the voltage with its unit, like 25V
```

## Three kinds of result

| Heading in the output | Meaning | Blocks the export? |
| --- | --- | --- |
| `part data error(s)` | Something is wrong. | Always. `--allow-incomplete` doesn't help. |
| `required field(s) missing` | Something the part needs isn't there yet. | Yes, unless you pass `--allow-incomplete`. |
| `thing(s) to check` | Worth a look, maybe fine. | No. |

If you don't know a value yet, leave the field out. Don't write `TBD`, `?` or `-`. Those look like data, so they're reported as errors. The one exception is `value`, which every entry needs: an empty or placeholder `value` is reported as missing, with a reminder to copy the value from the schematic.

## Writing ratings

copperhead reads every rating, but it never guesses a unit. A few rules cover most cases:

- **Include the unit.** Write `25V`, `100nF`, `0.1W` or `1/4W`. A plain `25` isn't a voltage. Resistances are the exception: `10k` and `4K7` are fine.
- **Don't drop the leading zero.** Write `0.1W`, not `01W`. copperhead refuses `01W` because it can't tell whether you meant 1 W or 0.1 W.
- **Give the test condition** when the datasheet does, after an `@`: `45mΩ @ 4.5V`, `3A @ 30%`, `2000h @ 105°C`. Ratings measured under different conditions aren't compared with each other.
- **Write tolerance** as a percent or in the part's own unit: `±5%`, `±0.25pF`.
- **Keep AC and DC apart.** `250Vac` goes in `voltageAc`, not `voltage`.
- **Give both ends of a range:** `1.8V..3.6V`, `-40°C..85°C`. An en dash works too, as datasheets print it: `-40°C–125°C`.
- **Use a point, not a comma, for decimals.** A value like `4,7k` could mean 4.7k or 4700, so copperhead won't read it. Write `4.7k` or `4k7`, in the parts file and on the schematic. A comma next to a chip size, as in `0402,100nF`, is fine.

On P-channel and PNP parts you can copy the minus signs from the datasheet or leave them out. `45mΩ @ -4.5V` and `45mΩ @ 4.5V` mean the same thing there.

[The parts manifest](/reference/parts-manifest/#spec-fields-by-category) lists every rating field for each kind of part, with an example of each.

## Common messages

### `"50" has no unit`

```text
  - C1, C2 (component "CL10B104KB8NNNC"): specs.voltage: "50" has no unit; write the voltage with its unit, like 25V
```

Write `"50V"`.

### `needs its gate voltage`

```text
  - Q1: specs.rdsOn: on-resistance needs its gate voltage, like "32mΩ @ 4.5V"
```

A MOSFET's on-resistance depends on the gate voltage, so include it, as the message shows.

### `is not a resistor field (did you mean …)`

```text
  - R1, R2 (component "RC0603FR-0710KL"): "specs.tolerence" is not a resistor field (did you mean "tolerance"?); resistor fields: type, resistance, tolerance, power, composition, circuit, elements, terminals, tempco, voltage, features
```

A typo. Fix the key name. Until you do, the real field also counts as missing.

### `is a placeholder`

```text
  - R1, R2 (component "RC0603FR-0710KL"): "manufacturer" "TBD" is a placeholder; leave the field out until it is known
```

Delete the field until you know the value.

### `alternate …: 16V is less than 50V`

```text
  - C1, C2 (component "CL10B104KB8NNNC"): alternate Murata GRM188R71H104KA93D: rated voltage: 16V is less than 50V
```

An alternate must be at least as good as the part on every rating you give it. Pick a different alternate, or correct the rating if you mistyped it.

Some ratings are grades, and there the rule is the datasheet one: X7R can replace X5R, but X5R can't replace X7R, and C0G can replace either.

### `no "alternates"`

```text
  - R1, R2 (component "RC0603FR-0710KL"): no "alternates"; give a second source {"manufacturer", "mpn"}, or "singleSource" with the reason there is none
```

Add a second source, or add `"singleSource"` with the reason there isn't one.

### `no specs.dielectric`

```text
  - C1, C2 (component "CL10B104KB8NNNC"): no specs.dielectric (dielectric); a capacitor of technology mlcc needs it, like "X7R"
```

What a part needs depends on what kind it is. A ceramic (`mlcc`) capacitor needs a dielectric, and an aluminum electrolytic needs ripple current and lifetime instead. The message tells you which kind it assumed.

### `is not in "components"`

```text
  - C2: component "CL10B104KB8NNNX" is not in "components" (did you mean "CL10B104KB8NNNC"?)
```

The entry names a component that doesn't exist, usually because of a typo.

### `the same LCSC number`

```text
  - component "RC0603FR-0710KL" (R1, R2) and component "AO3400A" (Q1) have the same LCSC number C98220 but different MPNs, RC0603FR-0710KL and AO3400A; JLCPCB would place one part on both
```

JLCPCB places parts by LCSC number, so one of the two numbers is wrong. Check both against LCSC.

### Things to check

These don't block anything:

- Two part numbers that differ only by `O` and `0`, or `I`, `1` and `L`. One may be a typo.
- One part used with two different footprints. Sometimes that's intended, as with hand-solder pads or a TO-220 standing or lying flat, and the JLCPCB file gets one line per footprint.
- A component that no entry uses.
- The board asks for an automotive grade that none of its listed standards covers for some parts.

## When the export refuses with `BOM.md drifts`

```text
BOM.md drifts; edit docs/parts.intent.json (never BOM.md, which is its render), run `copperhead parts render`, and resolve any schematic drift `copperhead check` reports before ordering:
```

Either `BOM.md` was edited by hand, or you changed the parts file and haven't rendered it yet. Run `copperhead parts render`, then `copperhead check`, and export again.
