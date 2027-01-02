# Design: add-autoroute-stage

## Context

See proposal.md for the problem. These are the facts the design rests on. The first three were checked on this branch's base (`fdc628a`); the rest are external and are confirmed by task 1.

- `kicad-cli pcb export` (KiCad 10.0.8) has no Specctra/DSN target, and `kicad-cli pcb import` does not accept SES. KiCad's own interchange with autorouters goes only through the `pcbnew` Python module.
- KiCad 10.0.8's **bundled** Python (on macOS, inside the app's `Python.framework`) imports `pcbnew` headless and exposes `ExportSpecctraDSN` and `ImportSpecctraSES`. #252 confirmed the same with the system Python on Ubuntu (`/usr/lib/python3/dist-packages`). No X server or running KiCad is needed.
- A stock macOS developer machine has no Java runtime (the system `java` is the "Unable to locate a Java Runtime" stub). The no-router path is therefore the common case, not an edge case.
- **Confirmed by task 1.2 on KiCad 10.0.8 (bundled Python 3.9):**
  - The signatures are `ExportSpecctraDSN(BOARD, path) -> bool`, `ImportSpecctraSES(BOARD, path) -> bool` and `SaveBoard(path, BOARD, aSkipSettings=False) -> bool`. `LoadBoard(path)` reads the `.kicad_pro` beside the board.
  - Net classes from `.kicad_pro` (`net_settings.classes` plus `netclass_patterns`) are exported as `(class <name> <nets…> (rule (width <µm>) (clearance <µm>)))`. A 0.5 mm / 0.3 mm `Power` class came out as `(width 500) (clearance 300)`.
  - The DSN starts `(pcb "<absolute dsn path>" …`, so its hash depends on the scratch path. D9 hashes the DSN with that first line normalised.
  - `ImportSpecctraSES` returns `False` on a session without a `(library_out …)` section.
  - `SaveBoard` writes the current format (`version 20260206`, nets by name, `(embedded_fonts no)`) whatever the input format, so the imported copy is only ever read, never kept.
  - `ImportSpecctraSES` **deletes the board's existing unlocked tracks and vias** and replaces them with the session's wiring. On `test/fixtures/route/prerouted.kicad_pcb`, the board had 2 tracks before importing `routed.ses` and 29 after. D2 therefore locks existing copper on the scratch copy before export, so the router treats it as fixed, and the splice refuses an import that lacks any original copper item.
  - Every pcbnew call prints a harmless `wxApp` "traits" assert on stderr. The helper's success is judged by its JSON result line and exit code, never by an empty stderr.
- Freerouting is a GPL-3.0 Java application with a headless CLI that takes a DSN and writes an SES.
- **Confirmed by tasks 1.1 and 1.3 on Freerouting 2.6.0 (released 2026-11-25):**
  - The flags are `-de <dsn>`, `-do <ses>`, `-mp <passes>` and `-mt <threads>`, with settings overrides in the form `--section.key=value`. Every run logs `Freerouting v<version>`, which is where the adapter reads the version from.
  - 2.6.0 is compiled for **Java 25** (class-file version 69); on Java 21 it fails with `UnsupportedClassVersionError`. The adapter therefore asks the jar itself (`-h` probe) rather than assuming a minimum, and reports the Java it needs (class-file version N is Java N − 44).
  - **Telemetry is on by default** (`profile.allow_telemetry: true`, analytics enabled). Every run passes `--profile.allow_telemetry=false --usage_and_diagnostic_data.disable_analytics=true --logging.file.enabled=false --gui.enabled=false`. With all network denied (`sandbox-exec … (deny network*)`), 2.6.0 routes the fixture to the same session byte for byte.
  - Freerouting writes its settings file to the user's application-support folder on first run. That is outside the repo and holds no design data.
  - Single-thread runs on one DSN give byte-identical sessions (three runs compared, and a 4-thread run on this small board matched too). D9's reproducibility claim holds at the default `threads: 1`.
  - The DSN does **not** carry the board's copper-to-edge clearance. On the fixture, Freerouting ran two GND tracks 0.44 mm from the edge against a 0.5 mm rule; the read-back DRC caught it and the route was refused. The export copy therefore gets keepout strips along every Edge.Cuts edge, as wide as the edge clearance (see D2). They exist only on the export copy.
  - The DSN also leaves out other geometry that DRC enforces, found by re-routing real EDA Bench boards:
    - **Copper graphics** (a solder jumper's bridge polygon, board-level copper shapes and text): a route ran 0.1 mm from JP1's bridge.
    - **Unplated holes' clearance:** a route ran 0.38 mm from a USB-C peg hole with a 0.5 mm clearance.

    The export copy gets keepouts for both, like the board edge.
  - Freerouting **narrows tracks as they enter fine-pitch pads** (`router.automatic_neckdown`, on by default), down to 0.10 mm under a 0.2 mm board minimum: 36 `track_width` findings on picopd. Every run passes `--router.automatic_neckdown=false`. 2.6.0 also deprecates `-mp`/`-mt` in favour of `--router.autorouter.max_passes` and `--router.max_threads`, which the adapter uses.
  - When its passes stall short of the pass limit, 2.6.0 **re-routes the whole board with six fallback strategies**, each about as long as the first route, and one of them necks tracks down to 0.15 mm whatever the board allows ("Fallback auto-neckdown (neck_width_um=150.0)"). On a four-layer STM32 logger they took the run past the 30-minute cap and gained one connection. Every run passes `--router.autorouter.fallback_strategies=none`.
  - Its **optimizer stage** (pull-tight, via removal) then ran 13 minutes for two passes on that board, removed no via and routed nothing more, and the session is only written after it. Every run passes `--router.optimizer.enabled=false`. With both, the logger routes in four minutes to the same completion.
  - KiCad's SES import gives new items random uuids and saves them in an order that follows those uuids, so the same session imports in a different order on each run. The splice inserts new copper in a canonical geometric order, which makes the board text byte-identical across repeated routes.
- Routing is a search, and Freerouting's optimiser is multi-threaded. With more than one thread, two runs on the same DSN can produce different copper.
- The pcbnew Python API crashes in `ZONE_FILLER.Fill` when run headless (#494's design). Pours are filled by `kicad-cli`, never by the router helper.
- The repo's board writers splice spans located by `src/kicad/spans.ts` and never serialize a parse tree (SPEC §1.3). The zone filler (`src/kicad/zones.ts`) already works on a scratch copy beside the project's rule files, splices only what changed, and checks the splice by reading it back through KiCad.

## Goals / Non-Goals

**Goals:**

- `create` produces a fully routed, DRC-clean board on a machine with Java and Freerouting installed.
- Every routed board differs from its placed board only by new copper and refreshed fills.
- Without a router, the behaviour is today's, and the draft says why it is unrouted.
- One routing engine, behind one public API, serves the pipeline step, the `auto_route` tool and `doctor`. The autorouter itself sits behind an adapter interface, so it can be replaced (D0).

**Non-Goals:**

- Writing our own router. Copperhead delegates routing (SPEC §1.2).
- Optimising placement for routability. The agent still places by rule; a placer is #497's territory.
- Differential-pair length or phase tuning. A routed pair is named in Draft quality as untuned.
- A TypeScript DSN emitter or a circuit-json path (#231). The adapter boundary allows them later.
- Making routing completeness a `check` or fab gate (`add-fab-release-gate` task 1.1).

## Decisions

### D0: The routing engine is a folder with one public API, and routers are adapters

The structure mirrors `src/schematic-engine/` (#542). The router has two boundaries.

**Outer boundary: `src/routing-engine/index.ts`.** This is the only file code outside the folder may import:

```ts
// src/routing-engine/index.ts
export { routeBoard } from './route.js';                 // D2: scratch copy → route → splice → refill → read-back
export { discoverRouter } from './discovery.js';         // D5: availability, used by create, auto_route, doctor
export { RouteError, RouterUnavailableError } from './errors.js';
export { netClassGaps } from './netclass.js';            // D8: constraints vs .kicad_pro, checked before routing
export type { RouteResult, RouteOptions, RouterIdentity, RouterAvailability, RouteOutcome } from './types.js';
```

The callers are `src/commands/create.ts` (the route step), `src/capabilities/handlers.ts` (`auto_route`), `src/commands/doctor.ts`, and `src/agent/runmeta.ts` (types only). `test/routing-engine-boundary.test.ts` fails when a file under `src/` outside the folder imports anything else from it. It uses the #542 boundary test's matcher, widened to catch side-effect imports, per the #542 review. Tests and dev scripts may import internals.

**Inner boundary: the router adapter.** Routing is done through Specctra DSN in, SES out. Everything KiCad-specific (export, import, splice, fills, read-back) sits on the engine's side of that line, and a router only ever sees a DSN file:

```ts
// src/routing-engine/types.ts
export interface RouterAdapter {
  readonly name: string;                                   // 'freerouting'
  discover(env: RouterEnv): Promise<AdapterAvailability>;  // { ok: true, version } | { ok: false, missing, hints }
  route(dsnPath: string, sesPath: string, opts: AdapterRunOptions): Promise<AdapterRun>;
  // AdapterRunOptions: threads, maxPasses, timeoutSec, signal; AdapterRun: { version, stdoutTail, exitCode }
}
```

`adapters/freerouting.ts` is the only adapter in this change. A second router (a different jar, a native binary, or a future in-process TypeScript router reading the same DSN) is a new file in `adapters/` plus a `router.engine` config value. It needs no change in `create`, the tool or `doctor`. If a TypeScript DSN emitter later replaces the `pcbnew` export, it replaces `specctra.ts` behind the same `routeBoard` contract.

Folder layout:

```text
src/routing-engine/
  index.ts              public API (the only import target outside the folder)
  types.ts, errors.ts   RouteResult, RouterIdentity, RouterAdapter, RouteError, RouterUnavailableError
  route.ts              routeBoard: D2 orchestration, D3 read-back, D4 fill ordering
  discovery.ts          D1 interpreter search + adapter.discover, cached per process
  specctra.ts           DSN export / SES import through the helper
  specctra-helper.py    argument-only pcbnew script, run with KiCad's Python -I
  splice.ts             new segment/arc/via spans into the original text, net-form mapping
  netclass.ts           D8 constraint vs net-class check
  adapters/freerouting.ts
```

**Dependencies run one way.** The engine imports from `src/kicad/` (cli, spans, zones, report), `src/memory/constraints.ts` (types) and `src/util/`. Nothing in `src/kicad/` imports the engine. The engine never imports `src/agent/`, `src/capabilities/` or any provider. It is LLM-free and network-free, and its files are added to the LLM-free guard list in `test/draft-tools.test.ts` (or a sibling guard), as #542 did for the schematic engine.

**Shared utility.** The splice needs deterministic uuids, as the schematic emitter and board populate do. `uuidv5` moves to `src/util/uuid.ts` and all three import it from there, so neither engine depends on the other's API.

Alternatives: keeping the router in `src/kicad/route.ts`. That repeats the problem #542 fixed: callers would import whichever internal they needed, and the adapter seam would exist only by convention.

### D1: The interchange runs in KiCad's own Python, as a short-lived helper

`src/routing-engine/specctra-helper.py` takes only arguments (`export <board> <dsn>` or `import <board> <ses> <out>`). It imports `pcbnew`, loads the scratch board, and calls `ExportSpecctraDSN` or `ImportSpecctraSES` followed by `SaveBoard`, always on the scratch copy. It is run with `-I` (isolated mode), so neither the user's site-packages nor the working directory can shadow modules.

The interpreter is found in this order:
1. `COPPERHEAD_KICAD_PYTHON`.
2. The Python bundled with the KiCad install that the resolved `kicad-cli` belongs to: macOS `KiCad.app/Contents/Frameworks/Python.framework/Versions/*/bin/python3`, Windows `bin/python.exe`.
3. `python3` with the distro's `pcbnew` on its path (Linux).

A candidate counts only if it imports `pcbnew` and both Specctra functions exist, and its `pcbnew.Version()` matches the version `kicad-cli` reports.

Alternatives:
- **A TypeScript DSN emitter.** It avoids Python, but it reimplements KiCad's padstack and keepout export, and SES import would still need KiCad. #252 suggests keeping SWIG as the oracle, so SWIG goes first and an emitter can replace the export half later behind the same interface.
- **Driving pcbnew's GUI.** That isn't headless.

### D2: Route a scratch copy, splice only the new copper back

`routeBoard(boardPath, text?, opts)` does the following:
1. Writes the board text to a fresh temp directory under its own name, beside copies of `<stem>.kicad_pro` and `<stem>.kicad_dru`, as the zone filler does.
2. Locks every existing track, arc and via on the scratch copy (the helper's `export` does this before `ExportSpecctraDSN`, so KiCad writes them as protected wiring). On that export copy only, it also adds what DRC enforces and the DSN omits:
   - keepout strips along each Edge.Cuts edge, as wide as the copper-to-edge clearance;
   - keepouts over every copper graphic (footprint or board shapes, copper text), grown by the default clearance;
   - keepout discs around unplated holes, of drill radius plus their hole clearance;
   - keepouts on F.Cu and B.Cu under drawings and text in the front and back solder mask, grown by the default clearance: an opening in the mask (a "Bat+" label in bare copper) exposes what is under it, and a track there beside the pour is a mask bridge;
   - an inner layer that a rule area bans tracks from (but not vias) over the whole board is made a power layer, and leaves the area. KiCad exports such an area as a wire keepout, which Freerouting 2.6.0 also applies to vias, so a four-layer board with "inner planes: no tracks" routed with no via at all (59 of 164 connections left); as a power layer, it takes no tracks and vias pass through;
   - keepout strips over the thermal spokes a pour already makes: the pours are filled on the export copy, each pad that joins a pour through a thermal relief is probed in its four spoke directions, and of the spokes that reach the fill, the board's minimum count (`m_MinResolvedSpokes`) is kept out, those running deepest into open pour first. A strip is the spoke's width, from the pad's edge across the thermal gap and a fill's minimum width beyond. The DSN carries a pour as a plane, so without them the router runs other nets through the room the spokes need, and the read-back DRC refuses the route for a starved thermal (the TPS5430 buck lost one spoke to a route that was otherwise complete). Keeping out every spoke, or a moat around each pad, cost completion on denser boards, so only the minimum is reserved;
   - net-class clearances raised to the board's hole clearance less the narrowest via ring in use, when that is larger: the DSN carries copper-to-copper clearance only, and a track legally clear of a via's ring can sit too close to its drill (HackRF One: 0.254 mm to any hole, 0.127 mm between copper, 0.1 mm rings);
   - a pad's own clearance override, which the DSN cannot carry per pad: a net with such a pad moves into a copy of its class whose clearance covers the override (stricter than DRC, which applies it only near the pad, but the DSN has nothing finer), and a pad on no net gets a keepout grown by what its override adds to the default clearance. HackRF One's 0.178 mm pads under a 0.127 mm class otherwise got tracks 0.164 mm away;
   - net-class track widths raised to the board's minimum.

   After the export, inner signal layers whose pours cover at least 80% of the board are made three times as costly for tracks (an `autoroute_settings` scope with a `layer_rule` per layer, after the layers in the DSN's structure, where Freerouting reads it). KiCad calls such a layer a signal layer, so the router used it as freely as the outer ones and cut the plane: on HackRF One, 64% of the route's length was on its inner GND and supply layers, against the maker's 2%. Pour cover cannot tell a plane from a signal layer flooded around its tracks (HealthyPi Move routes half its length inside 90% pours), so the layer is made costly rather than closed: the router still uses it where it has to. Three was chosen on HackRF One, moteus x1 and HealthyPi Move: at five, HealthyPi Move routed 154 of 188 connections against 163 with no cost; at three, 166, with HackRF One at 0.9% of its length on inner layers (maker 2%, 64% before) and moteus x1 at 28% (maker 14%, 68% before); at two, HealthyPi Move routed 170 and moteus x1 rose to 33%. Then it exports the DSN, runs the router, and imports the SES into a second scratch file. `SaveBoard` reformats that file in KiCad 10's style; that is fine because it is only read.
3. Puts back, on the imported copy, every track, arc and via the board had before routing that the session left out. KiCad's SES import deletes all tracks before adding the session's, and Freerouting writes only what it routed, not the wiring the DSN gave it as fixed, so without this a partly routed board loses its own copper in the import and the splice refuses it. Items are matched by geometry, width (a via's size, drill and layers; an arc's midpoint), layer and net, and counted as a multiset, so duplicate or overlapping tracks come back as many times as the board had them. Routed zero-length segments are then deleted: Freerouting can end a wire on a repeated point, which joins nothing, and where it sits on another net's track DRC reports two tracks crossing (HackRF One).
   Then it collects the top-level `segment`, `arc` and `via` items of the imported copy, keyed by their content less the uuid, that are not in the original.
4. Inserts each one, with a deterministic uuid derived from its content, before the original board's closing parenthesis. Footprints, pads, nets, the net table and existing copper are never touched.
5. Refreshes the pour fills on the spliced text through `refreshZoneFills` (D4).
6. Reads the result back through KiCad and checks it (D3).
7. Repairs what the route alone left wrong, each followed by one more splice and read-back:
   - routed tracks and vias that connect nothing (a router's stub of a pour net into pour the refill cut away) are dropped from the imported copy, never any item the board had before;
   - thermal pads the read-back DRC finds newly starved get stitching vias of the pour's net, joined to a substantial piece of the same net's pour on another layer and clear of every other item. A spoke that reaches only an island KiCad does not count gets a via in that island; a spoke with nothing to land on, because the pour beyond it was cut off and removed, gets a via just past the thermal gap in its direction, which keeps that pocket filled. The pads come from KiCad's own findings, so a pad the board was already starving is left alone. A pour the route leaves split (an unrouted connection with a pour at an end) gets the same kind of via between each piece of its pour and each piece of the same net's pour it overlaps on another layer, largest first and up to 40 tries a net, each kept only when KiCad's connectivity then counts fewer unconnected items, so a via that joins nothing new is taken back. A fragmented pour (ESP32-C3's GND: 17 pieces on one side, 22 on the other) often joins only through one particular pair. A pad boxed in on every side by other nets is not fixed this way. When at most ten pads are still starved after it, they get one more pass:
     - the routed copper of other nets within clearance of any of their four spoke strips is deleted from the imported copy;
     - the copy is exported again with all four of those pads' spokes kept out and the rest of the route fixed;
     - the router routes just the deleted connections, and its session is imported as before.

     The pass is kept only when fewer pads are starved, no other DRC finding appears and no connection is lost; otherwise the first route stands, and the read-back still refuses a starved pad.
   - ground pours are stitched across layers, as designers do (TPS5430: 164 of its maker's 178 vias are on no track). Each ground net (`GND…`, `AGND`, `PGND`…) whose pour fills two or more layers gets a through via at every point of a grid where:
     - its pour covers the via and its clearance on two or more layers;
     - every other layer there is its pour too, or free of any other net's pour;
     - the via is clear of other nets' items, of holes and of the board edge.

     The pitch is the board's area over 150, square rooted, held to 2 to 5 mm (`router.groundVias`, `router.groundViaPitchMm`). Another net's plane is never punched, since a via there could cut pieces of it off. A piece of any net's pour that touches nothing of its net gets a via into a piece of the same net on another layer that does. The whole step is undone if the read-back finds it added a DRC finding or an unrouted connection.

It returns `{ text, report, unroutedBefore, unroutedAfter, identity, introduced }`, or raises. `introduced` lists the DRC finding types the route added, compared with the same board just before routing. Findings are matched one by one, by type and items (each item's description and position), as a multiset: a count per type would let a new finding hide behind an old one of the same type that the route happened to clear. Isolated islands of pour are matched by their zone alone, since a refill moves the pieces a zone keeps: a route may not leave any zone with more islands than it had (BMS C1's stripped board has 32 and its route 10, all in new places). Any failure on the way, KiCad's DRC included, reaches callers as a `RouteError`. `auto_route` decides on it rather than on a fully clean DRC, so a board's pre-existing findings don't block a route that adds none (real boards usually have some). The pipeline still requires a clean DRC, because its placed board passed one before routing. It `RouterUnavailableError` / `RouteError`. It never writes `boardPath`.

Net references in the imported items are rewritten to the original board's own form: a net code on KiCad 8/9 boards, a name on KiCad 10 boards. This uses the original net table, so the format version never changes. A net in the import that the original does not have fails the route. So does an original copper item with no geometric match in the import, which would mean the router moved copper it was told was fixed. Items are matched on type, layer, coordinates rounded to 1 nm, width or size and drill, and net name, never on text, because the imported copy is in KiCad 10 syntax and the original may not be.

Alternatives:
- **Copying the imported board over the original.** That reformats and upgrades the whole file (the PR #478 problem).
- **Re-serializing a parse tree.** That breaks the no-round-trip invariant.

### D3: The splice is checked by reading it back through KiCad

The spliced text is run through DRC beside the rule files. Its unrouted count and findings, by type, must equal those of the imported copy. If they differ, the splice is wrong (a missed item, or a net mapped wrongly) and the route fails, naming the difference (AC-24.5). The router's own claims are not trusted; DRC on the spliced text is the only measure.

### D4: Pours are refilled after routing, and the router sees no stale fill

Freerouting treats pours in the DSN as planes, so the router has to see each pour's outline, not stale fill polygons. The export runs on a scratch copy whose pours have been refreshed by `refreshZoneFills` first. After the splice, fills are refreshed again, because new tracks cut into the pours, and the final DRC and unrouted count read those fills.

Without refill support (KiCad 8, or teardrops stored as zones, per #494 D10), routing still runs. The final DRC then reads stored fills, and the result says the fills were not refreshed. #523's rule applies: a refill failure other than "unavailable" fails the route instead of falling back.

### D5: Unavailability is a typed result, decided before any export

`RouterUnavailableError extends RouteError` carries `missing: ('pcbnew' | 'java' | 'freerouting')[]` and one install hint for each. Discovery is cached per process. The checks are:
- **pcbnew:** D1's interpreter search.
- **Java:** run `java -version` (JAVA_HOME's `java` first, else PATH). The macOS stub's "Unable to locate a Java Runtime" counts as missing. When Java and the jar are both present, a `-h` probe of the jar reports its version, or the Java it needs when this one is too old.
- **Freerouting:** `router.freeroutingJar` in config, then `COPPERHEAD_FREEROUTING_JAR`. Copperhead never downloads it: the jar is GPL-3.0 and the user installs it. The hint names the release page and both settings.

`doctor` calls the same discovery (AC-24.26). The pipeline and `auto_route` treat `RouterUnavailableError` differently from `RouteError` (D6, D7).

### D6: Pipeline step, run after the agent's placement passes

The layout-draft attempt runs as today until the agent's `finish` passes its gates. In `create.ts`, after a successful attempt and before `isComplete`, the pipeline then:
- **Router unavailable:** records the reason in the run metadata and passes it to the completion check, which requires Draft quality to name it (AC-24.15/16). The board stays as placed.
- **Net-class rules unmet** (D8): routing does not run. The attempt is treated as failed, with a gap naming the constraint, and the next attempt's prompt gets it.
- **Otherwise:** calls `routeBoard`, and judges the route by what it added, as the other two callers do. When the route adds no DRC finding and either connects something or leaves nothing unrouted, the step (a board whose pours connect it only once refilled counts: the refilled board is what gets written):
  - writes the board, and re-checks it in place;
  - labels Draft quality: a complete route says so; a partial one states the unrouted count and names each connection left;
  - adds a `docs/CHANGELOG.md` entry for the routing, which gates the commit: if it cannot be written, the board and LAYOUT.md are restored and the attempt fails naming it;
  - commits the result as the attempt's verified board.

  When the route fails, connects nothing while leaving connections unrouted, or adds a DRC finding, the step writes nothing, so the board is still the placed board the attempt committed. It then sends the router's report (the nets still unrouted, or the findings, and why) into the next attempt as the failure cause. Stage recovery's existing attempt budget and escalation apply unchanged.

  A clean partial route completes the stage. The completion check accepts only the route step's own "Autorouted, partially" line stating the board's unrouted count. A draft labelled while no router was available states the count too, but was never routed, so it does not count. A board with nothing left to route (a resume on a board routed earlier) is accepted, not failed for making no progress. The first version failed the stage on any unrouted connection, which made a machine with a router installed less likely to finish `create` than one without. Only 5 of the 11 surveyed real boards route completely (their makers' boards: 8 of 11), and the connections left are often not a placement problem the agent can fix. So the gate is what the route adds, and what is left is labelled, as the stage already does for a draft with no router.

Routing happens outside the agent run, but it writes the board only after `finish` gated the placement, and its own DRC is gated the same way. It never writes through `edit_file`. The stage is the change the pipeline already authorised (the populate step writes the board under the same authority).

The step is the stage's only router run: `create` withholds `auto_route` from the layout-draft agent (AC-24.33). The step makes routing happen whether or not the model asks for it, and the tool stays for `do` runs and MCP, where nothing else routes. A call to it anyway is answered with why: the pipeline routes the board after `finish`, or, on a machine where no router can run, the board stays unrouted for this draft. The first version gave the layout-draft agent the tool too, so it could re-route after moving parts in a repair and a partial route would not cost a whole attempt. It did not work that way:
- **The model routed an unfinished placement.** The prompt said to route last. A live run (the USB-C breakout, v0.14.0) called `auto_route` with 18 new DRC findings on the board, then moved parts, and the stage stopped for a human (#590). AC-24.31 now refuses that route, but only after spending a DRC on it.
- **An in-run partial route failed the attempt it was meant to save.** The step routes again after `finish`, with the agent's copper fixed, and a router that stopped at a partial route may find nothing more. Re-run with the real router on that run's placement, the in-run route went from 20 to 8 unrouted connections (DSN and SES hashes equal to the live run's). The step's route then went from 8 to 8 in another 14 s. It made no progress, so the step failed the attempt and sent it to the supervisor and a retry. Routed by the step alone, the same 20-to-8 route is a clean partial route, written, labelled and completing the stage (AC-24.13).
- **Every in-run route is router time the step spends again.** On the surveyed boards one route takes up to 27 minutes at one thread (D9).

Routing feedback inside an attempt would need the step to accept a board the agent already routed partially, and to skip its own run when nothing changed since. Routability now comes back from the step's route, through the next attempt's prompt.

Two costs come with this, both left to follow-ups:
- **A second route sometimes helps, and the stage no longer gets one.** In the review of #704, a second route on a real 71-part `create` board took one placement from 15 to 11 unrouted connections (106 s), and another from 11 to 10 (84 s). The step could repeat its route while each run still improves.
- **A board that reaches the step already partly routed still fails it.** The step does not accept copper it did not add. A project that the old in-run route stopped, when resumed, or a board partly routed with `copperhead route --write` before `create`, comes back from the step's route with nothing more connected, and the attempt fails for making no progress. Accepting and labelling such a board, when it passes DRC and the router can add nothing, would change this decision.

### D7: `auto_route` is an ordinary board edit

It is spec-gated, like `fill_zones` (AC-22.13). It is declared in `src/capabilities/handlers.ts` beside `edit_file` and `write_file`, with `requiresUnlock`, so it is absent from the tool list until edits unlock, and it is not a capability of any read-only skill. On success it writes the board through the same path as `move_footprint`: the board is snapshotted for rollback, marked touched, and the last DRC result is invalidated. On `RouteError` or `RouterUnavailableError` it writes nothing and returns the reason. Like `copperhead route --write` and the pipeline step, it writes only if the board on disk is still the one it routed: a board saved meanwhile (in KiCad, say) is left as saved, and the route is reported as not written. Its description tells the agent the router honours net classes and that it should place first and route last.

Within a run it routes only a finished placement (#590). A live `create` run showed why: the agent called `auto_route` while its placement still had 18 DRC findings, moved parts to fix them, and `move_footprint` moves a footprint and its pads, not the tracks routed to them. The tracks were left dangling or across pads of other nets, nothing could remove them, and a re-route over them was refused: KiCad gives a track the net of the pad it touches when it loads the board, so the shorting tracks came back from the import on another net and the splice did not find them. So:

- `auto_route` refuses while the run's own edits have added DRC findings, judged against the board at the start of the run (silkscreen aside, which routing cannot touch, and findings inside a single library footprint, which move with it and which the agent cannot fix). Findings the board had at the start still never block it.
- Copper added since the start of the run that now adds DRC findings of its own (the board with it has findings the board without it does not) is removed with the span writer, and the board is routed again without it. Copper on the board at the start of the run is never removed: the agent deletes that with `edit_file`, as the refusal says.
- The splice names existing copper that came back on another net for what it is, rather than as copper the router changed.

`copperhead route --write` is the one writer outside an agent run and the pipeline, so it carries its own check. It writes on the route's DRC, the same rule as `auto_route`: a route that adds no DRC finding and either connects something or leaves nothing unrouted and changes the board (`worthWriting`), so a board whose pours only connect it once refilled is written refilled by all three callers, and a board already routed is not rewritten. `auto_route` and the pipeline step also skip the router when the board in place has nothing unrouted. It also runs the configured schematic's ERC and reports the result in its output and in the run's `run-end` event. ERC does not block the write: routing changes only the board, and the schematics of real boards commonly carry findings of their own. Of the eleven surveyed boards, eight fail ERC, all on findings no route can touch (unconnected pins, undriven power pins, library mismatches). Blocking would refuse to route them while proving nothing about the route.

### D8: Width and clearance budgets become net-class rules the router reads

`record_constraint` gains optional `kind` (`track-width` | `clearance`) and `nets` (validated against the netlist, AC-24.19/20). Before routing, a deterministic check reads the scratch project's `.kicad_pro` (`net_settings.classes` and `netclass_patterns`, plus netclass assignments) and, for each constraint with `kind` and `nets`, resolves every named net's class and compares that class's `track_width` or `clearance` with `min`. The check fails closed: a `constraints.json` or `.kicad_pro` that will not parse blocks the route rather than counting as no constraints, and a board with no `.kicad_pro` has no net classes, so each of its layout constraints is a gap.

The agent sets the classes by editing the `.kicad_pro` JSON with `edit_file`. That file is already in its sandbox, and the edit is spec-gated like any other. A dedicated `set_net_class` tool is left for later if the model proves unreliable at this.

`ExportSpecctraDSN` writes net classes into the DSN as `(class …)` rules with width and clearance, so the router honours them. AC-24.18 checks this end to end on the copper.

Most boards in the routing survey put one minimum width in the Default class and widened power tracks by hand, outside any class (TPS5430's switch node: 2.0 to 2.5 mm under a 0.25 mm class). Routed at the class's width, every supply is clean by DRC and too narrow for its current. So on the export copy, each power net with two or more pads that is still in the Default class moves into a generated copy of its class, wider. A power net has a power pin, or a supply or ground name (`GND…`, `VCC…`, `VDD…`, `VAA`, `VBUS`, `VIN…`, `VBAT…`, `+5V`, `3V3`, `V+`, `SW…`); sense, control and monitor lines on a supply are left out. Its width is the widest of the board's own predefined track widths (or twice the class's width when it has none) no wider than the smallest pad on the net nor than 1 mm: a track wider than a fine-pitch pin cannot reach it with neck-down off.
- A net in a class of its own keeps that width, since the designer chose it.
- A recorded track-width constraint still blocks the route until its class meets it.
- Widening never narrows anything.
- The result names the nets widened and the power nets the pad limit kept at the minimum (HackRF One's GND), so a human can set their class.

On the seven boards checked, the heuristic flagged 58 nets, 52 of which the makers had widened.

Wider tracks also take room. On dense boards they cost connections (ESP32-C3: 75 of 84 routed at class widths, 70 widened), and on the DMX baseboard they crowded seven GND pads into starved thermals, so the route could not be written where the class widths route completely and clean. So when the widened route adds a DRC finding, the board is routed once more at class widths, and the better route is kept: one adding no finding first, then fewer findings, then fewer connections left. The result names the power nets that stayed at their class's width. A route that is merely partial keeps its widths, since routing twice would double the time on every large board.

Alternatives: parsing widths out of free-text constraint values. That is ambiguous and can't be validated, which is why #328's B-21 was invisible.

### D9: Deterministic settings, recorded

The defaults are `router.threads: 1`, `router.maxPasses: 20` and `router.timeoutSec: 1800`, all configurable. The timeout started at 600 s; three of the eleven surveyed boards (HackRF One, moteus x1, HealthyPi Move) need 18 to 27 minutes, and a stopped run loses everything, since Freerouting writes its session only when it finishes. The timeout is shared by the router's runs in one route, not given to each: a route can run the router up to four times (the main route, a second pass round starved pads, and both again at class widths). Each run gets what is left, and a later pass is not started with less than a minute left. Exporting the board, DRC, pour refills and the repair steps are not charged to it: each has its own subprocess timeout. A single thread makes repeated runs on one DSN comparable. If task 1.3 shows that Freerouting at one thread is still not byte-stable, the design records that and keeps the hashes as the explanation rather than claiming reproducibility.

The pass limit stays at 20. Measured at 40 and 80 passes: the STM32 logger and moteus x1 routed no more connections (123 of 164, 240 of 263) in two to four times as long, HealthyPi Move did not finish within an hour at either, and only ESP32-C3 gained (72 to 77 of 84, at 40 and at 80). A small, dense board can be given `router.maxPasses: 40`.

The steps after the router keep that: every limit on their work is a fixed count, not a time budget, so a busy machine stitches the same board the same way (40 tries a net and 120 in all for split pours, 300 pieces for islands; the helper's 300 s timeout is only a guard). The second routing pass, and the ground step, start from the spliced text, whose order is canonical, never from KiCad's save of the imported copy, which follows random uuids: a DSN made from that lists wires in a different order on each run, and Freerouting routes it differently (ESP32-C3: 71 then 70 connections). Run twice on the eleven surveyed boards, the router's DSN and session matched on every board.

The run metadata records the router version (from the jar's manifest or its `--version`), threads, passes, the DSN and SES sha256, the unrouted counts before and after, and the outcome. On timeout the process tree is killed (execa's `forceKillAfterDelay` with `cleanup`), and the route fails with the limit named. This is the same mechanism #524 proposes for kicad-cli.

### D10: Prompt and Draft quality

The stage-5 prompt drops "route power and short critical nets". It tells the agent that:
- routing runs after its placement;
- its levers are placement, the outline, and net classes;
- the stage has no `auto_route`: the pipeline routes once, after `finish`, and a route it cannot keep comes back to the next attempt naming what is left (AC-24.33, D6). The workflow prompt of a run that withholds `auto_route` leaves it out of the tools that unlock, and does not say to call it.

The Draft quality requirement adds:
- **When routed:** the router and its version, and that differential pairs are untuned.
- **When unavailable:** the reason, the install hint, and the unrouted count.

The completion check verifies that the section carries the label, names each missing piece, says how to install it, and states the board's own unrouted count. It does not check prose quality.

## Risks / Trade-offs

- **Python inside a TypeScript CLI.** The helper is about 40 lines and runs only in KiCad's own interpreter, but interpreter discovery differs on each OS. Mitigations: the `COPPERHEAD_KICAD_PYTHON` override, the version-match check, and a `doctor` report. Linux distros that ship `kicad-cli` without `python3-pcbnew` will show "router unavailable".
- **Java as a dependency.** Most developer machines lack it, so most first runs degrade. The label and the `doctor` hint keep that honest. Bundling a JRE is rejected because of size and licensing.
- **The router can fail where a human would not.** Dense boards, poor placement, and fine-pitch BGAs fan out badly. A partial route goes back to the agent with the nets named; repeated failure exhausts the stage's attempts as today and stops for a human. That is correct, but it can make `create` stop later than it does now (today it "completes" with ratsnest).
- **DSN export quirks.** Custom pad shapes, keepouts inside footprints (antenna areas), and board-edge clearance are exported by KiCad's own code, so they are as good as KiCad's, not ours. The live test covers the ESP32 keepout fixture.
- **Run time.** Freerouting on a large board can take minutes. The run is bounded by `timeoutSec`, and that cost is paid only when a router is installed.
- **Licensing.** Freerouting is GPL-3.0. It is run as a separate, user-installed process and never linked, vendored or downloaded by copperhead, so the Apache-2.0 package is unaffected. The README states this.

## Migration Plan

There is no data migration. Boards and projects without a router behave as today, apart from the required Draft quality label. A resume on a board the previous version left unrouted, on a machine with a router, re-enters layout-draft: completion now requires zero unrouted connections, so the stage is no longer complete. The routing step then runs on the committed placement.
