---
title: Routing survey
description: copperhead's router on eleven real boards, from a 30-part oscillator to HackRF One, compared with how their makers routed them.
sidebar:
  order: 6
---

copperhead routes a placed board by handing it to an external autorouter on a scratch copy, then splicing only the new copper back into your file and checking it with KiCad's own DRC. A route that adds a DRC finding is never written. [How routing works](#how-routing-works) gives the steps; this page shows what that does on real boards.

Each board below is a published open-hardware design from the copperhead GitHub organisation: copperhead's own example designs, and the boards the copperhead console offers as examples, which are mirrored from their makers. For each one:

1. The maker's board, opened and saved by KiCad 10, is the **published** version.
2. Every track, arc and via, every teardrop, every copper shape on a net and every pour fill is removed. Placement, outline, pours (unfilled), net classes and rules stay. That is the **stripped** board, and the job.
3. `copperhead route` routes the stripped board with Freerouting 2.6.0 on one thread, as it would in your repository. The result is not written back; the routed board is read from the run's own record.
4. KiCad DRC runs on all three with pours refilled, and the copper is rendered.

The renders show every copper layer, front silkscreen and the board edge, with pours left unfilled so the routing is visible: a pad joined only through a pour (often GND) has no track to it.

## Results

Routing the eleven boards from stripped took copperhead from 1816 connections to route down to 130, with no DRC finding added on nine of them. "Clean" means the route added no DRC finding the stripped board did not already have. `copperhead route --write` and the agent's `auto_route` write any clean route that connects something; the layout step of `copperhead create` writes only a complete, clean one.

| Board | Layers | Parts | Connections routed | Result | Track length (routed / published) | Vias (routed / published) | Time |
|---|---|---|---|---|---|---|---|
| [5 V variable-frequency 555 oscillator](#555) | 2 | 30 | 34 / 34 (100%) | complete, clean | 182 mm / 185 mm | 10 / 18 | 14 s |
| [Quiet Orbit QO-R1 ambient lamp](#quiet-orbit) | 2 | 27 | 31 / 31 (100%) | complete, clean | 359 mm / 384 mm | 10 / 24 | 14 s |
| [TPS5430 12 V to 5 V buck converter](#tps5430) | 2 | 37 | 35 / 35 (100%) | complete, clean | 236 mm / 262 mm | 9 / 178 | 14 s |
| [HassRoomSensor](#hass-room-sensor) | 2 | 31 | 67 / 67 (100%) | complete, clean | 504 mm / 604 mm | 39 / 67 | 14 s |
| [ESP32-C3-DevKit-Lipo Rev D](#esp32-c3) | 2 | 61 | 75 / 84 (89%) | partial, clean | 714 mm / 1096 mm | 71 / 88 | 64 s |
| [STM32 portable data logger](#stm32-logger) | 4 | 90 | 124 / 164 (75%) | partial, clean | 1623 mm / 1985 mm | 124 / 213 | 367 s |
| [OpenEVSE Plus v6.5.1](#openevse) | 6 | 111 | 161 / 161 (100%) | complete, clean | 1214 mm / 1146 mm | 65 / 161 | 73 s |
| [BMS C1](#bms-c1) | 4 | 210 | 273 / 290 (94%) | partial, clean | 3016 mm / 2950 mm | 200 / 805 | 405 s |
| [HealthyPi Move](#healthypi) | 6 | 88 | 163 / 188 (86%) | partial, clean | 1544 mm / 2354 mm | 183 / 186 | 1632 s |
| [moteus x1](#moteus-x1) | 6 | 187 | 231 / 263 (87%) | adds findings | 1905 mm / 2295 mm | 206 / 1087 | 1188 s |
| [HackRF One](#hackrf-one) | 4 | 437 | 492 / 499 (98%) | adds findings | 7980 mm / 9047 mm | 643 / 498 | 1078 s |

## Against the published boards

"Clean" is a DRC verdict, and DRC checks a board against its own rules. It does not check that a track is wide enough for its current, or that a ground plane is still whole. Measured on the published and routed boards (`compare.py`), two things set copperhead's routes apart from their makers':

| Board | Width, published (min / median / max, mm) | Width, copperhead | Length at 0.4 mm or wider, published / copperhead | Nets copperhead routed narrower | Length on inner layers, published / copperhead |
|---|---|---|---|---|---|
| 555 oscillator | 0.2 / 0.3 / 0.4 | 0.25 only | 41% / 0% | 1 of 14 | 2-layer |
| Quiet Orbit QO-R1 | 0.25 / 0.25 / 0.5 | 0.25 / 0.25 / 0.5 | 40% / 41% | 0 of 15 | 2-layer |
| TPS5430 buck | 0.25 / 1.0 / 2.5 | 0.25 only | 88% / 0% | 11 of 13 | 2-layer |
| HassRoomSensor | 0.2 / 0.25 / 1.0 | 0.2 only | 21% / 0% | 20 of 20 | 2-layer |
| ESP32-C3-DevKit-Lipo | 0.127 / 0.254 / 1.016 | 0.127 only | 41% / 0% | 34 of 34 | 2-layer |
| STM32 data logger | 0.2 / 0.2 / 0.8 | 0.2 / 0.2 / 0.8 | 20% / 23% | 1 of 60 | 0% / 0% |
| OpenEVSE Plus | 0.2 / 0.3 / 1.27 | 0.2 only | 41% / 0% | 70 of 71 | 47% / 41% |
| BMS C1 | 0.2 / 0.25 / 0.5 | 0.25 / 0.25 / 0.4 | 25% / 8% | 41 of 113 | 4% / 0% |
| HealthyPi Move | 0.152 / 0.2 / 0.3 | 0.2 only | 0% / 0% | 32 of 70 | 54% / 62% |
| moteus x1 | 0.152 / 0.254 / 0.4 | 0.152 / 0.152 / 0.384 | 4% / 0% | 83 of 88 | 14% / 68% |
| HackRF One | 0.152 / 0.203 / 1.27 | 0.127 only | 10% / 0% | 318 of 318 | 2% / 64% |

- **Track width comes from the net class.**
  - copperhead routes every net at its net class's width.
  - Most of these makers put one minimum-width class on the board and widened power tracks by hand.
  - So TPS5430's switch node, input and output are 0.25 mm where its maker used 2.0 to 2.5 mm, and OpenEVSE's protective earth is 0.2 mm where its maker used 1.27 mm.
  - Where a board puts its widths in net classes (Quiet Orbit, the STM32 logger), copperhead matches them.
  - Until copperhead picks widths from a design's current requirements, put power nets in a net class of the width they need before routing, or record a track-width constraint, which blocks the route until the class meets it.
- **Inner layers that are planes are routed through.**
  - HackRF One's C2 is a ground pour over the whole board, and moteus x1's inner layers are all split power and ground pours.
  - KiCad marks those layers as signal layers, so the router used them: about two-thirds of copperhead's track length on those boards is on inner layers, against 2% and 14% of the makers'.
  - That cuts the planes. On moteus x1 it very likely accounts for the isolated pieces of pour the route adds.

Scored by copperbench's router-track rules, where a strict pass means fully routed and no DRC finding added, the published boards pass on 8 of 11 boards and copperhead's routes on 5. Completion is 99.4% for the published boards and 92.8% for copperhead.

## What these boards changed in the router

Each fix below came from one of these boards failing, and each is now part of every route.

| Board | What went wrong | What copperhead does now |
|---|---|---|
| tps5430 | The router ran signals through the room a pad's thermal spokes need, starving them. | Keeps the board's minimum number of existing spokes out of the router's reach. |
| DMX baseboard (a copperbench fixture) | Tracks walled off the pour beside a pin, leaving its spokes on an island. | Adds a stitching via in the island, or just past a cut-off spoke, joined to the same net's pour on another layer. |
| OpenEVSE, STM32 logger, ESP32-C3 | A route split a pour in two. | Tries a via in each smaller piece and keeps it only if KiCad then counts fewer unconnected items. |
| 555 oscillator | Re-routing an already routed board was refused: the router's session leaves out the wiring it was given as fixed, so the import lost it. | Puts the fixed copper back after the import, so partly routed boards route too. |
| ESP32-C3 | The router left GND stubs and vias that connect to nothing. | Drops routed tracks with a free end, and vias joined on fewer than two layers. |
| hass-room-sensor | A track ran under "Bat+" written in the bottom solder mask, bridging it to the pour. | Keeps tracks out from under mask openings. |
| STM32 logger | A rule area kept tracks off the inner layers; the router also read it as banning vias, so the board routed with none. | Exports such inner layers as power planes, which vias pass through. |
| STM32 logger | Freerouting's fallback strategies re-routed the board six times, one of them with 0.15 mm tracks under a 0.2 mm minimum, past the time limit. | Runs Freerouting without fallbacks or its optimizer stage: the logger went from a 30-minute timeout to six minutes. |
| HackRF One | Tracks passed vias legally by copper but too close to their drill holes: 199 hole-clearance findings. | Raises net-class clearances to cover the board's hole clearance. |

## Known limits

- **Per-pad clearance overrides** are not passed to the router. HackRF One has two pads with their own 0.178 mm clearance, and the route passes them at 0.176 mm and 0.164 mm; DRC finds it and copperhead does not write the route.
- **Pour pieces connected to nothing** are not stitched yet. On moteus x1 the route leaves 63 isolated pieces of pour where the stripped board had 28.
- **Dense pin fields**: a thermal pad boxed in by other nets on every side cannot get a spoke back without a different route. DRC finds it and the route is not written.
- **Track widths and plane layers**, above: a route can be clean by DRC and still not be the board its maker would build.
- **Not every connection routes.** Five boards routed completely; the other six were left with between 1% (HackRF One) and 24% (STM32 logger) of their connections open. A partial route reports the connections still open; `create` does not write it.
- **Routing quality beyond DRC** is not judged: the router does not know about impedance, matched lengths, return paths or current beyond what the board's net classes and rules say. Mains (OpenEVSE) and RF (HackRF One) layouts in particular need a human's review, whatever DRC says.

<a id="how-routing-works"></a>

## How routing works

`copperhead route`, the layout-draft step of `copperhead create`, and the agent's `auto_route` tool all run the same engine:

1. Copy the board, beside its project and rule files, to a scratch directory, and refill its pours.
2. Export it to Specctra DSN through KiCad's own `pcbnew`. Existing copper is exported as fixed. On the export copy only, copperhead adds what the DSN would leave out: board-edge clearance, copper shapes with no net, unplated holes, solder-mask openings, thermal spokes, inner planes and hole clearance.
3. Run the router (Freerouting, which you install separately) with no network, one thread and a fixed pass limit, so the same board routes the same way twice.
4. Import its session into a second copy, put back any fixed copper the session left out, and drop routed copper that connects nothing.
5. Splice only the new tracks, arcs and vias into your board's text, leaving every other byte as it was. Refill and run DRC.
6. Add stitching vias where the route starved a thermal pad or split a pour, and check again.
7. Write the board only if DRC finds nothing the route added: for `route --write` and `auto_route`, when it connected something; for `create`, when every connection is routed.

Install and configuration: [Board routing in the README](https://github.com/copperheadhq/copperhead#board-routing-optional) and the `router` keys in [Configuration](/reference/configuration/).

## Licences

Each board is its maker's work, under the licence shown beside it; the renders on this page are images of those designs and stay under the same licence. copperhead's own boards are CERN-OHL-S-2.0 for the hardware. The example boards are mirrored unchanged from their makers in [copperheadhq/example-boards](https://github.com/copperheadhq/example-boards).

## Reproducing this

The scripts are in [`scripts/routing-survey/`](https://github.com/copperheadhq/copperhead/tree/main/scripts/routing-survey): `survey.sh` clones each board at its pinned commit, strips, routes, measures and renders it; `publish.py` prints this page's results and sections; `compare.py` prints the comparison with the published boards.

KiCad 10.0.8, Freerouting 2.6.0 on Java 25, one thread, 20 passes, a 30-minute limit (`router.timeoutSec: 1800`; the default is 600), on an Apple-silicon Mac; times are wall clock with three boards routing at once. KiCad 6 and 7 boards (HackRF One, ESP32-C3-DevKit-Lipo) were opened and saved by KiCad 10 first; copperhead routes KiCad 8 and later. The stripped board is the published one with every track, arc, via, teardrop, on-net copper shape and pour fill removed, as in copperbench's router track.

## The boards

<a id="555"></a>

### 5 V variable-frequency 555 oscillator

By copperhead, [CERN-OHL-S-2.0](https://github.com/copperheadhq/copperhead-555-oscillator). Routed DRC: hole_clearance 4; as published: hole_clearance 4.

**Stripped**

![5 V variable-frequency 555 oscillator, stripped](/routing/555/start.png)

**As published**

![5 V variable-frequency 555 oscillator, as published](/routing/555/golden.png)

**Routed by copperhead**

![5 V variable-frequency 555 oscillator, routed by copperhead](/routing/555/routed.png)

<a id="quiet-orbit"></a>

### Quiet Orbit QO-R1 ambient lamp

By copperhead, [CERN-OHL-S-2.0](https://github.com/copperheadhq/copperhead-quiet-orbit). Routed DRC: clean; as published: clean.

**Stripped**

![Quiet Orbit QO-R1 ambient lamp, stripped](/routing/quiet-orbit/start.png)

**As published**

![Quiet Orbit QO-R1 ambient lamp, as published](/routing/quiet-orbit/golden.png)

**Routed by copperhead**

![Quiet Orbit QO-R1 ambient lamp, routed by copperhead](/routing/quiet-orbit/routed.png)

<a id="tps5430"></a>

### TPS5430 12 V to 5 V buck converter

By copperhead, [CERN-OHL-S-2.0](https://github.com/copperheadhq/copperhead-tps5430-buck-converter). Routed DRC: clean; as published: clean.

**Stripped**

![TPS5430 12 V to 5 V buck converter, stripped](/routing/tps5430/start.png)

**As published**

![TPS5430 12 V to 5 V buck converter, as published](/routing/tps5430/golden.png)

**Routed by copperhead**

![TPS5430 12 V to 5 V buck converter, routed by copperhead](/routing/tps5430/routed.png)

<a id="hass-room-sensor"></a>

### HassRoomSensor

By Fabian Sauter (electronics4fun), [MIT](https://github.com/copperheadhq/hass-room-sensor). Routed DRC: copper_edge_clearance 2, courtyards_overlap 1, silk_edge_clearance 1; as published: copper_edge_clearance 2, courtyards_overlap 1, silk_edge_clearance 1, via_dangling 5.

**Stripped**

![HassRoomSensor, stripped](/routing/hass-room-sensor/start.png)

**As published**

![HassRoomSensor, as published](/routing/hass-room-sensor/golden.png)

**Routed by copperhead**

![HassRoomSensor, routed by copperhead](/routing/hass-room-sensor/routed.png)

<a id="esp32-c3"></a>

### ESP32-C3-DevKit-Lipo Rev D

By Olimex, [CERN-OHL-S-2.0](https://github.com/copperheadhq/example-boards/tree/main/esp32-c3-devkit-lipo). Routed DRC: hole_clearance 6, silk_edge_clearance 75, silk_overlap 15, starved_thermal 9; as published: hole_clearance 6, silk_edge_clearance 75, silk_overlap 15, starved_thermal 4. Stitching vias added: 3. Dangling routed copper dropped: 4.

**Stripped**

![ESP32-C3-DevKit-Lipo Rev D, stripped](/routing/esp32-c3/start.png)

**As published**

![ESP32-C3-DevKit-Lipo Rev D, as published](/routing/esp32-c3/golden.png)

**Routed by copperhead**

![ESP32-C3-DevKit-Lipo Rev D, routed by copperhead](/routing/esp32-c3/routed.png)

<a id="stm32-logger"></a>

### STM32 portable data logger

By copperhead, [CERN-OHL-S-2.0](https://github.com/copperheadhq/copperhead-stm32-data-logger). Routed DRC: silk_over_copper 50, silk_overlap 40; as published: silk_over_copper 50, silk_overlap 40. Stitching vias added: 4. Dangling routed copper dropped: 1.

**Stripped**

![STM32 portable data logger, stripped](/routing/stm32-logger/start.png)

**As published**

![STM32 portable data logger, as published](/routing/stm32-logger/golden.png)

**Routed by copperhead**

![STM32 portable data logger, routed by copperhead](/routing/stm32-logger/routed.png)

<a id="openevse"></a>

### OpenEVSE Plus v6.5.1

By OpenEVSE, [CC-BY-SA-3.0](https://github.com/copperheadhq/example-boards/tree/main/openevse-plus). Routed DRC: clean; as published: clean. Stitching vias added: 1.

**Stripped**

![OpenEVSE Plus v6.5.1, stripped](/routing/openevse/start.png)

**As published**

![OpenEVSE Plus v6.5.1, as published](/routing/openevse/golden.png)

**Routed by copperhead**

![OpenEVSE Plus v6.5.1, routed by copperhead](/routing/openevse/routed.png)

<a id="bms-c1"></a>

### BMS C1

By Libre Solar, [CERN-OHL-W-2.0](https://github.com/copperheadhq/example-boards/tree/main/bms-c1). Routed DRC: isolated_copper 10, silk_edge_clearance 4; as published: silk_edge_clearance 4. Stitching vias added: 2. Dangling routed copper dropped: 8.

**Stripped**

![BMS C1, stripped](/routing/bms-c1/start.png)

**As published**

![BMS C1, as published](/routing/bms-c1/golden.png)

**Routed by copperhead**

![BMS C1, routed by copperhead](/routing/bms-c1/routed.png)

<a id="healthypi"></a>

### HealthyPi Move

By Protocentral, [CERN-OHL-P-2.0](https://github.com/copperheadhq/example-boards/tree/main/healthypi-move). Routed DRC: clearance 5, courtyards_overlap 23, malformed_courtyard 10, mirrored_text_on_front_layer 69, shorting_items 2, silk_edge_clearance 18, silk_over_copper 8, silk_overlap 23, solder_mask_bridge 42, starved_thermal 2, text_height 14; as published: clearance 11, courtyards_overlap 23, items_not_allowed 8, malformed_courtyard 10, mirrored_text_on_front_layer 69, shorting_items 7, silk_edge_clearance 18, silk_over_copper 8, silk_overlap 23, solder_mask_bridge 47, starved_thermal 8, text_height 14, track_dangling 6, via_dangling 2. Stitching vias added: 1. Dangling routed copper dropped: 2.

**Stripped**

![HealthyPi Move, stripped](/routing/healthypi/start.png)

**As published**

![HealthyPi Move, as published](/routing/healthypi/golden.png)

**Routed by copperhead**

![HealthyPi Move, routed by copperhead](/routing/healthypi/routed.png)

<a id="moteus-x1"></a>

### moteus x1

By mjbots, [Apache-2.0](https://github.com/copperheadhq/example-boards/tree/main/moteus-x1). Routed DRC: clearance 1, courtyards_overlap 1, isolated_copper 63, shorting_items 1; as published: clearance 2, courtyards_overlap 1, hole_clearance 4, shorting_items 1. Dangling routed copper dropped: 12.

**Stripped**

![moteus x1, stripped](/routing/moteus-x1/start.png)

**As published**

![moteus x1, as published](/routing/moteus-x1/golden.png)

**Routed by copperhead**

![moteus x1, routed by copperhead](/routing/moteus-x1/routed.png)

<a id="hackrf-one"></a>

### HackRF One

By Great Scott Gadgets, [CERN-OHL-P-2.0](https://github.com/copperheadhq/example-boards/tree/main/hackrf-one). Routed DRC: clearance 2, nonmirrored_text_on_back_layer 1, padstack 2, silk_edge_clearance 13, starved_thermal 1, text_height 199, text_thickness 13; as published: nonmirrored_text_on_back_layer 1, padstack 2, silk_edge_clearance 13, text_height 199, text_thickness 13. Dangling routed copper dropped: 10.

**Stripped**

![HackRF One, stripped](/routing/hackrf-one/start.png)

**As published**

![HackRF One, as published](/routing/hackrf-one/golden.png)

**Routed by copperhead**

![HackRF One, routed by copperhead](/routing/hackrf-one/routed.png)
