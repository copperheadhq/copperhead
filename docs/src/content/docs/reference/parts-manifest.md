---
title: The parts manifest
description: Every field of docs/parts.intent.json version 2, what each part category needs, and how to check the file.
---

:::tip
This page lists every field. New to the parts file? Start with [Parts and the BOM](/parts/overview/).
:::

`docs/parts.intent.json` is the source of truth for the parts on a board. `docs/BOM.md` is rendered from it, and `copperhead export bom` orders from it. Edit the manifest, never the table.

Create one from an existing `BOM.md` with `copperhead parts import`, or let `copperhead create` write it. This page describes version 2. A version 1 manifest still works and exports as it always did.

## Example

```json
{
  "$schema": "./parts-intent.schema.json",
  "version": 2,
  "requirements": { "tempRange": "-40°C..85°C", "rohs": true },
  "components": {
    "RC0603FR-0710KL": {
      "category": "resistor",
      "manufacturer": "Yageo",
      "mpn": "RC0603FR-0710KL",
      "suppliers": [{ "supplier": "lcsc", "partNumber": "C98220" }],
      "alternates": [{ "manufacturer": "Vishay", "mpn": "CRCW060310K0FKEA" }],
      "specs": {
        "type": "general",
        "tolerance": "±1%",
        "power": "0.1W",
        "composition": "thick"
      },
      "tempRange": "-55°C..155°C",
      "rohs": true
    }
  },
  "parts": [
    { "ref": "R1", "component": "RC0603FR-0710KL", "value": "10k", "group": "MCU", "package": "0603" },
    { "ref": "R2", "component": "RC0603FR-0710KL", "value": "10k", "group": "MCU", "package": "0603" }
  ]
}
```

A part is described once, in `components`. Each entry in `parts` says where one goes on the board and names the part it uses. To use a different part in one place, add a component and name it there.

## Wrong data and missing data

`copperhead parts check` sorts what it finds into three groups:

| Group | Examples | Effect on `export bom` |
| --- | --- | --- |
| Errors | an unreadable rating, an unknown key, an alternate worse than the part, one LCSC number on two components | Always refuses |
| Missing | an entry that names no component, no manufacturer, no supplier, a spec the category needs | Refuses unless you pass `--allow-incomplete` |
| To check | two part numbers that differ only by `O` and `0`, a component nothing uses | Prints a `CHECK` line and exports |

If you don't know a value, leave the field out. A placeholder such as `TBD` or `-` is an error, because it looks like data. `value` is the exception: every entry needs one, so an empty or placeholder `value` counts as missing.

## Fields of an entry

| Field | Meaning |
| --- | --- |
| `ref` | One reference designator. One entry each, never `C5-C8`. Required. |
| `value` | The value as drawn on the schematic. Required. |
| `component` | The part fitted here, by its id in `components`. |
| `group`, `rationale` | The subsystem it belongs to, and why it is there. |
| `libId`, `footprint` | The KiCad symbol and footprint. |
| `package` | For a passive, instead of `libId` and `footprint`: `0603`, `SOD-123`. |
| `dnp` | `true` for a part that is not fitted. It keeps its data and is ordered nowhere. Mark the symbol "Do not populate" in KiCad too. |
| `offBoard` | `true` for something you buy that isn't on the board, like a battery with leads. |
| `noPart` | `true` for something on the board with nothing to buy, like a mounting hole. It names no component. |

## Fields of a component

The id can be any text. `parts import` uses the part number, or the LCSC number or the first refdes when there is none.

| Field | Meaning |
| --- | --- |
| `category` | What kind of part it is. Can be left out when the refdes makes it certain. |
| `manufacturer`, `mpn` | Who makes it, and the exact part number to order. |
| `suppliers` | A list of `supplier` (`jlcpcb`, `lcsc`, `digikey`, `mouser`, `other`), `partNumber` and optional `packaging`. |
| `alternates` | Other makers' parts that can replace it: `manufacturer`, `mpn`, and optionally `specs`, `tempRange` and `qualifications`, which must be as good as the part's. |
| `singleSource` | Why there is no alternate. Use it instead of `alternates`. |
| `specs` | The ratings, listed [by category](#spec-fields-by-category) below. |
| `tempRange` | Operating temperature range: `-40°C..125°C`. |
| `qualifications` | A list such as `["AEC-Q200-G1", "UL"]`. |
| `msl` | Moisture sensitivity level: `1`, `2`, `2a`, `3`, `4`, `5`, `5a`, `6`. |
| `rohs` | `true` or `false`. |
| `lifecycle` | `status` (`active`, `nrnd`, `ltb`, `obsolete`), with optional `asOf` date and `source`. |
| `verified` | `true` once a person has checked the part number against a datasheet. Without it the part is marked `(UNVERIFIED)` and left out of the order unless you pass `--include-unverified`. |

Two components can't have the same part number, and every entry that shares a component must have the same rating in `value`.

Some ratings are already in the design, so you don't write them again. A resistor's resistance, a capacitor's capacitance and the like are read from `value`. A connector's positions, rows, pitch and orientation are read from a footprint name such as `PinHeader_2x05_P2.54mm_Vertical`. If you do state one, it must agree.

The top-level `requirements` takes `tempRange`, `qualifications` and `rohs`. Every part you order must meet them.

An automotive standard is asked only of the parts it covers: `AEC-Q100` for ICs, `AEC-Q101` for diodes and transistors, `AEC-Q200` for passives. List each one your board needs. A better grade counts (`G0` meets `G1`). `parts check` warns about parts that no listed standard covers. Connectors, LEDs and other kinds with no standard here are not asked.

## Writing ratings

- **Include the unit.** `25V`, `100nF`, `0.1W` and `1/4W` are read. `25` is not a voltage. A resistance can be plain, such as `10k` or `4K7`.
- **Include the test condition** where the rating depends on one, after an `@`: `45mΩ @ 4.5V`. Two such ratings are compared only when their conditions match.
- **Give a tolerance in percent, or in the part's own unit** with its sign: `±5%` or `±0.25pF`.
- **Keep AC ratings apart:** `250Vac` goes in `voltageAc`, not `voltage`.
- **Copy a P-channel or PNP part's minus signs, or leave them out.** `45mΩ @ -4.5V` and `45mΩ @ 4.5V` are the same.
- **Give both ends of a range:** `1.8V..3.6V`, or with an en dash, `1.8V–3.6V`.
- **Write decimals with a point:** `4.7k` or `4k7`, never `4,7k`, which could also mean 4700.

## Agreement with the schematic

`copperhead check` compares the manifest with the KiCad symbols and reports a difference as drift. It never changes either file. It compares:

- whether each part is fitted and in the BOM (a setting on a whole sheet counts for every part on it)
- the symbol's `MPN`, `Manufacturer` and `LCSC` fields, when it has them
- symbol pins against footprint pads (a note says which weren't checked when a footprint library isn't installed)
- a stated `pinMap` against the symbol's pin names
- a stated `case` against the footprint's size

## Checking it in your editor

Save the schema beside the manifest, and name it in the manifest's `$schema` as in the example above:

```bash
copperhead parts schema > docs/parts-intent.schema.json
```

Editors that support JSON Schema then flag unknown fields and wrong types as you type, and suggest values. The schema can't check units, missing data or agreement between parts, so still run `copperhead parts check`.

## Spec fields by category

"Needed" says when leaving the field out counts as missing data. The last column says what an alternate's value must be, if it states one.

<!-- generated: fields -->

### capacitor

Assumed for refdes prefix `C`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `technology` | technology | required | `mlcc`, `aluminum`, `tantalum`, `polymer`, `film`, `supercap` | the same |
| `capacitance` | capacitance | required | `10uF` | the same |
| `voltage` | rated voltage | required | `25V` | at least |
| `tolerance` | tolerance | required | `±10%` | at most |
| `dielectric` | dielectric | required for mlcc, film | mlcc: `C0G`, `X5R`, `X6S`, `X6T`, `X7R`, `X7S`, `X7T`, `X7U`, `X8R`, `Y5V`, `Z5U`; film: `PP`, `PET`, `PEN`, `PPS` | the same, or a better grade |
| `ripple` | ripple current | required for aluminum, polymer | `1.2A @ 100kHz, 105°C` | at least |
| `lifetime` | lifetime | required for aluminum, polymer, supercap | `2000h @ 105°C` | at least |
| `size` | can size | required for aluminum; for polymer unless case is given | `8x10mm` | the same |
| `polarization` | polarization | required for aluminum, polymer | `polar`, `bipolar` | the same, or a better grade |
| `cathode` | cathode | required for tantalum | `MnO2`, `polymer` | the same |
| `case` | case | required for tantalum; for polymer unless size is given | `3528-21` | the same |
| `esr` | ESR | required for supercap | `50mΩ @ 100kHz` | at most |
| `thickness` | thickness | optional | `0.9mm` | at most |
| `safetyClass` | safety class | optional | `X1`, `X2`, `Y1`, `Y2` | the same, or a better grade |
| `softTermination` | soft termination | optional | `yes`, `no` | the same, or a better grade |
| `voltageAc` | AC voltage rating | optional | `275Vac` | at least |

### resistor

Assumed for refdes prefix `R`, `RN`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | resistor type | required | `general`, `array`, `current-sense` | the same |
| `resistance` | resistance | required | `10k` | the same |
| `tolerance` | tolerance | required | `±1%` | at most |
| `power` | rated power | required | `0.1W` | at least |
| `composition` | composition | required | `thick`, `thin`, `metal-film`, `metal-foil`, `wirewound`, `metal-element`, `carbon` | the same, or a better grade |
| `circuit` | array circuit | required for array | `isolated`, `bussed`, `divider` | the same |
| `elements` | element count | required for array | `4` | the same |
| `terminals` | terminal count | required for current-sense | `4` | the same |
| `tempco` | temperature coefficient | required for current-sense | `±100ppm` | at most |
| `voltage` | rated voltage | optional | `75V` | at least |
| `features` | features | optional | `anti-sulfur` | includes all |

### inductor

Assumed for refdes prefix `L`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | inductor type | required | `power`, `rf`, `coupled`, `common-mode` | the same |
| `inductance` | inductance | required | `10uH` | the same |
| `current` | rated current | required | `1A` | at least |
| `isat` | saturation current | required for power | `3A @ 30%` | at least |
| `dcr` | DC resistance | required for power | `50mΩ` | at most |
| `shielding` | shielding | required for power | `shielded`, `semi-shielded`, `unshielded` | the same, or a better grade |
| `srf` | self-resonant frequency | required for rf | `1GHz` | at least |
| `q` | Q factor | required for rf | `30 @ 100MHz` | at least |
| `windings` | winding count | required for coupled | `2` | the same |
| `turnsRatio` | turns ratio | required for coupled | `1:1` | the same |
| `lines` | line count | required for common-mode | `2` | the same |
| `impedance` | common-mode impedance | required for common-mode | `90Ω @ 100MHz` | at least |
| `tolerance` | tolerance | optional | `±20%` | at most |
| `irms` | RMS current | optional | `2A @ 40K` | at least |
| `core` | core material | optional | `ferrite`, `iron-powder`, `metal-composite`, `ceramic`, `air` | the same |

### ferrite

Assumed for refdes prefix `FB`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `impedance` | impedance | required | `600Ω @ 100MHz` | the same |
| `current` | rated current | required | `500mA` | at least |
| `dcr` | DC resistance | required | `200mΩ` | at most |
| `impedanceAtBias` | impedance under DC bias | optional | `300Ω @ 500mA` | at least |
| `lines` | line count | optional | `1` | the same |

### diode

Assumed for refdes prefix `D`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | diode type | required | `rectifier`, `schottky`, `zener`, `tvs`, `switching`, `bridge` | the same |
| `voltage` | reverse/working voltage | required | `40V` | at least |
| `current` | rated current | required | `1A` | at least |
| `forwardVoltage` | forward voltage | required for schottky | `0.5V @ 1A` | at most |
| `leakage` | reverse leakage | required for schottky | `100uA @ 40V` | at most |
| `zenerVoltage` | zener voltage | required for zener | `5.1V @ 5mA` | the same |
| `tolerance` | tolerance | required for zener | `±5%` | at most |
| `power` | rated power | required for zener | `0.5W` | at least |
| `standoff` | standoff voltage | required for tvs | `5V` | the same |
| `breakdown` | breakdown voltage | required for tvs | `6V` | at least |
| `clamp` | clamping voltage | required for tvs | `9.2V @ 10A` | at most |
| `peakPower` | peak pulse power | required for tvs | `400W @ 10/1000us` | at least |
| `polarity` | polarity | required for tvs | `uni`, `bi` | the same |
| `trr` | reverse recovery time | required for switching | `4ns` | at most |
| `channels` | channel count | optional | `1` | the same |
| `capacitance` | junction capacitance | optional | `1pF` | at most |

### led

Assumed for refdes prefix `LED`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `color` | color | required | `red`, `orange`, `amber`, `yellow`, `green`, `blue`, `white`, `ir`, `uv`, `rgb` | the same |
| `forwardVoltage` | forward voltage | required | `2V @ 20mA` | the same |
| `current` | rated current | required | `20mA` | at least |
| `wavelength` | wavelength | required for red, orange, amber, yellow, green, blue, ir, uv | `620nm @ dominant` | the same |
| `cct` | color temperature | required for white | `4000K` | the same |
| `topology` | topology | required for rgb | `common-anode`, `common-cathode` | the same |
| `intensity` | luminous intensity | optional | `200mcd @ 20mA` | at least |
| `viewingAngle` | viewing angle | optional | `120°` | the same |

### transistor

Assumed for refdes prefix `Q`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | transistor type | required | `npn`, `pnp`, `n-mosfet`, `p-mosfet`, `n-jfet`, `p-jfet`, `igbt`, `digital` | the same |
| `voltage` | Vce/Vds rating | required | `30V` | at least |
| `current` | Ic/Id rating | required | `5A` | at least |
| `pinMap` | pin map | required | `1=G,2=S,3=D` | the same |
| `rdsOn` | on-resistance | required for n-mosfet, p-mosfet | `45mΩ @ 4.5V` | at most |
| `vgsTh` | gate threshold voltage | required for n-mosfet, p-mosfet | `1.5V @ 250uA` | at most |
| `hfe` | current gain | required for npn, pnp | `200 @ 2mA` | at least |
| `r1` | base resistor | required for digital | `10k` | the same |
| `r2` | base-emitter resistor | required for digital | `47k` | the same |
| `power` | rated power | optional | `1W` | at least |
| `qg` | gate charge | optional | `10nC @ 4.5V` | at most |
| `vgsMax` | maximum gate voltage | optional | `20V` | at least |

### ic

Assumed for refdes prefix `U`, `IC`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `supplyRange` | supply range | optional | `1.8V..3.6V` | covers the range |
| `outputVoltage` | output voltage | optional | `3.3V` | the same |

### crystal

Assumed for refdes prefix `Y`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | type | required | `crystal`, `resonator` | the same |
| `frequency` | frequency | required | `16MHz` | the same |
| `loadCapacitance` | load capacitance | required for crystal | `12pF` | the same |
| `tolerance` | frequency tolerance | required for crystal | `±20ppm` | at most |
| `stability` | frequency stability | required for crystal unless parabolic is given | `±30ppm` | at most |
| `parabolic` | parabolic temperature coefficient | required for crystal unless stability is given | `-0.034ppm/°C²` | at most |
| `esr` | ESR | required for crystal | `60Ω` | at most |
| `mode` | oscillation mode | required for crystal | `fundamental`, `3rd-overtone` | the same |
| `builtInCaps` | built-in capacitance | required for resonator | `15pF` | the same |
| `driveLevel` | drive level | optional | `100uW` | at least |
| `aging` | aging | optional | `±3ppm` | at most |

### oscillator

Assumed for refdes prefix `OSC`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | oscillator type | required | `xo`, `tcxo`, `vcxo`, `ocxo`, `mems` | the same |
| `frequency` | frequency | required | `25MHz` | the same |
| `supplyRange` | supply range | required | `1.8V..3.6V` | covers the range |
| `output` | output type | required | `cmos`, `clipped-sine`, `lvds`, `lvpecl`, `hcsl` | the same |
| `pin1` | pin 1 function | required | `oe`, `standby`, `nc` | the same |
| `pullRange` | pull range | required for vcxo | `±50ppm` | at least |
| `stability` | frequency stability | optional | `±25ppm` | at most |
| `current` | supply current | optional | `5mA` | at most |

### connector

Assumed for refdes prefix `J`, `P`, `CN`, `CON`, `USB`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `series` | series | required | `PH` | the same |
| `positions` | position count | required | `4` | the same |
| `rows` | row count | required | `1` | the same |
| `pitch` | pitch | required | `2mm` | the same |
| `orientation` | orientation | required | `vertical`, `right-angle` | the same |
| `current` | rated current | optional | `2A` | at least |
| `voltage` | rated voltage | optional | `100V` | at least |
| `voltageAc` | AC voltage rating | optional | `250Vac` | at least |
| `gender` | gender | optional | `male`, `female`, `hermaphroditic` | the same |
| `plating` | contact plating | optional | `gold`, `tin`, `silver`, `nickel` | the same |
| `matingMpn` | mating part number | optional | `PHR-4` | the same |

### switch

Assumed for refdes prefix `SW`, `S`, `BTN`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | switch type | required | `tactile`, `slide`, `dip`, `rotary` | the same |
| `force` | operating force | required for tactile | `160gf` | the same |
| `height` | height | required for tactile | `4.3mm` | the same |
| `positions` | position count | required for slide, dip | `2` | the same |
| `form` | contact form | required for slide, dip | `SPST`, `SPDT`, `DPDT` | the same |
| `current` | rated current | optional | `50mA` | at least |
| `voltage` | rated voltage | optional | `12V` | at least |
| `voltageAc` | AC voltage rating | optional | `250Vac` | at least |

### relay

Assumed for refdes prefix `K`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `coilVoltage` | coil voltage | required | `5V` | the same |
| `form` | contact form | required | `1A`, `1B`, `1C`, `2A`, `2B`, `2C` | the same |
| `contactRatingAc` | AC contact rating | required unless contactRatingDc is given | `10A @ 250Vac` | at least |
| `contactRatingDc` | DC contact rating | required unless contactRatingAc is given | `10A @ 30V` | at least |
| `coilResistance` | coil resistance | optional | `70Ω` | the same |
| `latching` | latching | optional | `yes`, `no` | the same |

### fuse

Assumed for refdes prefix `F`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | fuse type | required | `fuse`, `resettable` | the same |
| `current` | rated current | required for fuse | `500mA` | the same |
| `voltage` | rated voltage | required unless voltageAc is given | `16V` | at least |
| `voltageAc` | AC voltage rating | required unless voltage is given | `250Vac` | at least |
| `speed` | speed | required for fuse | `fast`, `slow` | the same |
| `breakingCapacity` | breaking capacity | required for fuse | `50A` | at least |
| `holdCurrent` | hold current | required for resettable | `500mA @ 23°C` | the same |
| `tripCurrent` | trip current | required for resettable | `1A @ 23°C` | at most |
| `i2t` | melting I²t | optional | `0.05 A²s` | the same |
| `timeToTrip` | time to trip | optional | `100ms @ 8A` | at most |

### thermistor

Assumed for refdes prefix `RT`, `TH`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | thermistor type | required | `ntc`, `ptc` | the same |
| `resistance` | resistance at 25 °C | required | `10k` | the same |
| `tolerance` | tolerance | required | `±1%` | at most |
| `bValue` | B-value | required for ntc | `3950K @ 25/50` | the same |
| `power` | rated power | optional | `0.1W` | at least |
| `switchTemperature` | switch temperature | optional | `120°C` | the same |

### varistor

Always stated: no refdes prefix implies it.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `acVoltage` | maximum AC voltage | required | `275Vac` | the same |
| `varistorVoltage` | varistor voltage | required | `430V` | the same |
| `surgeCurrent` | surge current (8/20 µs) | required | `4500A` | at least |
| `energy` | energy | required | `80J` | at least |
| `clampVoltage` | clamping voltage | optional | `710V` | at most |

### optocoupler

Always stated: no refdes prefix implies it.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `output` | output type | required | `transistor`, `darlington`, `logic`, `triac` | the same |
| `channels` | channel count | required | `1` | the same |
| `ctr` | current transfer ratio | required | `50% @ 5mA` | at least |
| `isolation` | isolation voltage | required | `5000Vrms` | at least |

### buzzer

Assumed for refdes prefix `BZ`, `LS`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `type` | buzzer type | required | `magnetic`, `piezo` | the same |
| `drive` | drive | required | `self-drive`, `external` | the same |
| `voltage` | rated voltage | required | `5V` | the same |
| `frequency` | resonant frequency | required | `4kHz` | the same |
| `spl` | sound level | optional | `85dB` | at least |

### battery

Assumed for refdes prefix `BT`, `BAT`.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `chemistry` | chemistry | required | `lithium`, `li-ion`, `li-po`, `lifepo4`, `alkaline`, `nimh`, `silver-oxide`, `zinc-air` | the same |
| `size` | size | required | `CR2032` | the same |
| `voltage` | nominal voltage | required | `3V` | the same |
| `capacity` | capacity | optional | `220mAh` | at least |

### module

Always stated: no refdes prefix implies it.

| Field | Meaning | Needed | Example or values | An alternate must be |
| --- | --- | --- | --- | --- |
| `certifications` | certifications | optional | `FCC ID, CE` | includes all |

### mechanical

Assumed for refdes prefix `H`, `MH`, `FID`, `TP`.

No spec fields.

### other

Always stated: no refdes prefix implies it.

No spec fields.

<!-- /generated -->
