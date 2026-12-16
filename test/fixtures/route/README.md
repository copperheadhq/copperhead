# Routing fixtures (add-autoroute-stage)

These fixtures start from the drafting fixture (`test/fixtures/draft`) populated onto a board by `populateBoard`. The board has five parts (C1, J1, R1, R2, U1) and nine nets in a 30 × 20 mm outline.

`placed.kicad_pcb` and `prerouted.kicad_pcb` use KiCad 8 format (`version 20240108`, nets by code). The three `imported-*.kicad_pcb` files and the `grounded`, `masked`, `planes`, and `poured` boards use KiCad 10 format (`version 20260206`). Use KiCad 10 to open those fixtures.

| File | What it is |
| --- | --- |
| `placed.kicad_pcb` | The populated board, unrouted. |
| `placed.kicad_pro` | The scaffold project plus a `Power` net class (0.5 mm track, 0.3 mm clearance) assigned to `VCC` and `GND` by `netclass_patterns`. |
| `placed.kicad_dru` | The scaffold's custom rules (0.3 mm via drill). |
| `placed.dsn` | The routing engine's export of `placed` on KiCad 10.0.9 (`specctra-helper.py export`, so it includes the four Edge.Cuts keepout strips on both copper layers), with the first line's absolute path replaced by `placed.dsn`. The `Power` class appears as `(width 500) (clearance 300)`. The export test compares against it with `dsnDifferences` (`test/dsn-compare.ts`), not by hash, so a KiCad patch release that redraws pad geometry does not break it. Re-record it only when that comparison reports a difference. |
| `placed-kicad-10.0.8.dsn` | `placed.dsn` as KiCad 10.0.8 exported it, kept so a test can check that `dsnDifferences` treats exports from different KiCad patch releases as the same board. 10.0.8 inflates round-rect pads by about half a micron and names their padstacks after the inflated corner radius (`_140.533000_um`). Do not re-record it. |
| `freerouting-routed.ses` | **Real Freerouting 2.6.0 output** for `placed.dsn` (Java 25, `-mp 20 -mt 1`, telemetry off): all 8 nets routed, 0 violations. |
| `routed.ses` | A Specctra session that routes every connection: VCC on F.Cu, GND mostly on B.Cu through three vias, /DIV through two vias, SIG_IN on F.Cu. Imported into `placed` on KiCad 10.0.8, DRC beside `placed.kicad_pro` reports zero unrouted connections and no violations apart from `lib_footprint_issues` on a machine with no global footprint table. |
| `partial.ses` | `routed.ses` without SIG_IN and without the U1-3 leg of /DIV: two connections stay unrouted. |
| `moved-routed.ses` | **Real Freerouting 2.6.0 output** for `placed.kicad_pcb` with U1 moved to (106, 114) by `move_footprint` and no copper: the DSN `exportDsn` writes beside `placed.kicad_pro` at the engine's defaults (one thread, 20 passes, power widths on). Used to re-route after a move (#590). |
| `prerouted.kicad_pcb` | `placed` plus SIG_IN already hand-routed as two KiCad 8 segments (net 3). |
| `poured.kicad_pcb` | `placed` plus a GND pour on F.Cu over the whole board, thermal reliefs at the zone defaults. Its export keeps out two spokes for each of its four GND pads. |
| `masked.kicad_pcb` | `placed` plus the text "Bat+" drawn in the bottom solder mask (an opening in the mask). Its export keeps tracks off B.Cu beneath it. |
| `make-masked.py` | Writes `masked.kicad_pcb` from `placed.kicad_pcb` with KiCad's interpreter, like `make-poured.py`. |
| `make-poured.py` | Writes `poured.kicad_pcb` from `placed.kicad_pcb` with KiCad's interpreter: `<kicad python> -I make-poured.py placed.kicad_pcb poured.kicad_pcb`. |
| `make-ses.py` | Writes `routed.ses` and `partial.ses` from coordinates in millimetres: `python3 -I make-ses.py routed.ses full` or `… partial.ses partial`. |

`routed.ses` and `partial.ses` are **hand-written**, made before a Java runtime was available, and follow the session grammar KiCad's `ImportSpecctraSES` reads (it needs a `library_out` section). `freerouting-routed.ses` is real router output.
- `planes.kicad_pcb`: `placed.kicad_pcb` as a four-layer board, with a GND pour over the whole of In1.Cu, In2.Cu empty, and R1 pad 1 asking for 0.4 mm clearance of its own. It exercises the plane-layer trace costs and the per-pad clearance classes (design D2). Regenerate with `<kicad python> -I make-planes.py placed.kicad_pcb planes.kicad_pcb`.
- `grounded.kicad_pcb`: `placed.kicad_pcb` with a GND pour over the whole board on both F.Cu and B.Cu, for the ground-via grid (design D2). Regenerate with `<kicad python> -I make-grounded.py placed.kicad_pcb grounded.kicad_pcb`.
