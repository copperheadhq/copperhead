# Tasks

## 1. Confirm the external facts (design Context)

- [x] 1.1 Pin a Freerouting release. Record its headless flags (DSN in, SES out, pass limit, threads), its minimum Java version and how to read its version, in design.md Context. Verify: on a machine with Java, `java -jar <jar>` with those flags routes `test/fixtures/` open-key's exported DSN to an SES.
- [x] 1.2 Confirm the `pcbnew` signatures of `ExportSpecctraDSN` and `ImportSpecctraSES` in KiCad 9 and 10. Confirm that `ExportSpecctraDSN` writes net-class width and clearance as `(class …)` rules. Record the results in design.md. Verify: a DSN exported from a board with a 0.5 mm net class contains that class with width 500 (DSN units noted).
- [x] 1.3 Route one DSN three times at `threads: 1` and compare the SES hashes. Record in D9 whether runs are byte-stable.

## 2. Fixtures

- [x] 2.1 Add `test/fixtures/route/`, built from the open-key populated board. Contents: `placed` (unrouted), a `.kicad_pro` with a 0.5 mm `Power` net class assigned to the supply nets, a recorded `placed.dsn`, and a recorded `routed.ses` from task 1.1. Add a `partial.ses` with two connections removed, and a `prerouted` board variant holding one hand-routed track. Verify: plain DRC on `placed` beside its project passes with a nonzero unrouted count.

## 3. Routing engine (`src/routing-engine/`, design D0)

- [x] 3.0 Scaffold the folder from D0. Steps:
  - Create `index.ts`, exporting `routeBoard`, `discoverRouter`, `RouteError`, `RouterUnavailableError` and `netClassGaps`, and their types only.
  - Create `types.ts` with the `RouterAdapter` interface, and `errors.ts`.
  - Move `uuidv5` to `src/util/uuid.ts` and re-point the schematic emitter and `populate.ts` at it.
  - Add `test/routing-engine-boundary.test.ts`, using a matcher that also catches side-effect imports.
  - Add the engine's files to the LLM-free and network-free guard.

  Verify:
  - The boundary test fails on a planted `import '../routing-engine/route.js'` from `src/commands/` and passes once it is removed.
  - The guard test lists every file in the folder.
  - `npm run refboards` stays byte-identical after the `uuidv5` move.
- [x] 3.1 Interpreter discovery (D1): `COPPERHEAD_KICAD_PYTHON`, then KiCad's bundled Python next to the resolved `kicad-cli`, then `python3`. Accept a candidate only if it imports `pcbnew`, has both Specctra functions, and its version matches `kicad-cli`. Verify with unit tests on a stubbed filesystem and stubbed process runner: macOS bundle path found, version mismatch rejected, override wins.
- [x] 3.2 Java and jar discovery in `adapters/freerouting.ts` (`discover`), and `RouterUnavailableError` (D5) aggregated by `discoverRouter`. Treat the macOS stub as missing. Look up the jar from `router.freeroutingJar`, then `COPPERHEAD_FREEROUTING_JAR`. Never download. Each hint names what to install and the setting, and contains no absolute path. Verify: unit tests for no Java, the stub, Java below the minimum, and no jar, each naming the missing piece (AC-24.6, AC-24.7).
- [x] 3.3 `specctra-helper.py` and `specctra.ts`: argument-only `export` and `import` subcommands that run on the scratch path only, with exit codes and a one-line JSON result. Run it with `-I`. Verify: a live test (only when `pcbnew` is found) exports `placed` to a DSN that matches the recorded fixture apart from timestamps.
- [x] 3.4 `splice.ts`: `spliceRoutedCopper(original, imported)` (D2). Insert only new top-level `segment`/`arc`/`via` items, with deterministic uuids, before the closing paren. Map nets to the original's form (code or name). Throw on a net the original lacks. Keep the line endings. Verify with kicad-cli-free unit tests: every byte outside the insert is identical, existing tracks in `prerouted` are kept and not duplicated, the KiCad 8 net-code form is used for a KiCad 8 board, CRLF is kept, an unknown net throws, and the same input gives byte-identical output (AC-24.3, AC-24.4).
- [x] 3.5 `routeBoard(boardPath, text?, opts)`. Steps: scratch dir with the rule files; refresh fills before export (D4); export; the configured adapter's `route` with threads, passes and timeout, killing the process tree on timeout; import; splice; refresh fills; read-back DRC comparison (D3); return the identity record; clean up in `finally`. It never writes `boardPath`. Verify with a fake `RouterAdapter` that copies a recorded SES (so no Java is needed): `placed` + `routed.ses` gives zero unrouted and a clean DRC with the file on disk unchanged (AC-24.1); a hanging fake router is killed at the timeout (AC-24.8); the identity carries version, threads, passes and both hashes (AC-24.9); a corrupted splice fails naming the difference (AC-24.5); the run makes no network calls (AC-24.2: checked with the live router, `COPPERHEAD_TEST_ROUTER=1`, under macOS's no-network sandbox; CI does not run it, since it has no router installed).
- [x] 3.6 New tracks on `Power` nets are 0.5 mm. Verify: a live test with a real router on `placed` (AC-24.1, and 24.18 at fixture scale).

- [x] 3.7 Thermal spoke keepouts on the export copy (D2): for each pad that joins a pour through a thermal relief, keep the board's minimum number of its existing spokes out of the router's reach. Verify: exporting `poured` (placed plus a GND pour on F.Cu, from `make-poured.py`) keeps out two spokes for each of its four GND pads on F.Cu only, and `placed` keeps out none.

- [x] 3.8 Keep the copper a session leaves out (D2 step 3): the helper's `import` re-creates every pre-route track, arc and via missing from the imported copy. Verify: a live test routes `prerouted` with the real router, keeps its hand-routed segments byte for byte, and routing the result again adds nothing.
- [x] 3.9 Repairs after the read-back (D2 step 7): drop routed copper that connects nothing (`tidy`), and give newly starved thermal pads stitching vias (`stitch`, pads from `starvedPads` on the read-back DRC), each followed by one more splice and read-back; the route command reports `stitched` and `tidied`. Verify: unit tests for `starvedPads`; on copperbench's stripped dmxsun baseboard, the starved pads fall from 8 to 3.

- [x] 3.10 Export and router settings found by re-routing real boards (D2, Context): keepouts under solder-mask openings; inner layers banned to tracks over the whole board exported as power layers; Freerouting run with `fallback_strategies=none` and the optimizer off; `tidy` also drops routed vias joined on fewer than two layers; class clearances cover the board's hole clearance; split pours are stitched (`splitPours`), keeping only vias that reduce KiCad's unconnected count. Verify: `masked` keeps tracks off B.Cu under its mask text; the adapter's command line test; the routing survey in `docs/` (task 9.2).
- [x] 3.11 Point coordinates are copied out as integers before KiCad frees the items they came from (the restore read freed memory, which made a re-route of a routed board fail intermittently). Verify: the live `prerouted` test passes repeatedly.
- [x] 3.12 Routing-quality fixes from comparing routes with the published boards (D2): inner signal layers mostly poured are made costly for tracks (`poured_inner_layers`, `add_layer_costs`); pads' own clearance overrides reach the router through net classes or keepouts (`clearance_for_pads`); split pours are stitched pair by pair of overlapping pieces; routed zero-length segments are dropped at import (`drop_points`). Verify: the session-with-a-repeated-point import test; `planes` fixture export tests; on HackRF One and moteus x1 the routed inner-layer share falls toward the maker's, with no completion lost on HealthyPi Move; HackRF One loses its pad clearance findings.
- [x] 3.13 Power nets in the Default class are routed wider (D8, AC-24.29): `widen_power_nets` on the export copy; `widened` and `powerAtMinimum` in the result, `copperhead route`'s report, the `auto_route` reply and Draft quality. Verify: the fixture with GND and VCC in Default routes them at 0.5 mm and with its Power class leaves them alone; on the survey, TPS5430's supplies are no longer at 0.25 mm.
- [x] 3.14 Ground vias (D2, AC-24.30): after routing, a grid of through vias stitches the ground net's pour wherever it fills two or more layers, at an adaptive pitch (about 3 mm, 2 to 5 mm, capped near the board's area / 9 mm²), each clear of other nets, holes, pads and the edge. On by default; `router.groundVias: false` turns it off, `router.groundViaPitchMm` sets the pitch. Verify: a two-layer fixture with GND poured on both sides gains vias only where both fills cover one, DRC adds nothing; on the survey, via counts move toward the makers'.
- [x] 3.15 Isolated pour pieces (D2): a pour piece touching nothing of its net after the ground grid gets a via into a piece of its net on another layer that does; grid and island vias are each kept only when they add no DRC finding. Verify: moteus x1's isolated pieces fall, and the result counts those left.
- [x] 3.16 Boxed-in thermal pads (D2): pads still starved after the stitch (at most 10) have the routed copper across their free spoke directions deleted (`clear-spokes`; a direction another net's pad blocks is skipped), those directions kept out 1.5 mm further than a spoke, and only those connections routed again in one more router pass, kept only when fewer pads are starved and nothing else is worse. Verify: copperbench's DMX baseboard routes complete and clean (3 starved pads before).
- [x] 3.17 Pass limit: measured `router.maxPasses` 40 and 80 against 20 on the STM32 logger (123 of 164 at all three), moteus x1 (240 of 263 at all three, in up to four times as long), HealthyPi Move (166 of 188 at 20; past an hour at 40 and 80) and ESP32-C3 (72 of 84 at 20, 77 at 40 and 80). The default stays 20 (design D9).
- [x] 3.18 `router.timeoutSec` defaults to 1800, and a timeout names the board's unrouted connection count and the setting. Verify: the adapter test and the timeout message test.

## 4. Constraints to net classes

- [x] 4.1 `record_constraint`: add optional `kind` (`track-width` | `clearance`) and `nets`, validated against the schematic netlist when one exists. Update the schema in `define.ts` and the storage in `src/memory/constraints.ts`, so old registries still load. Verify: unit tests for AC-24.19 (stored, with obligations opened) and AC-24.20 (unknown net refused, registry unchanged).
- [x] 4.2 `routing-engine/netclass.ts`: `netClassGaps(project, constraints)` (D8; the netlist check of a constraint's nets happens when it is recorded, in `record_constraint`), exported from `index.ts`: resolve each constrained net's class from `.kicad_pro` assignments and patterns, and compare its `track_width`/`clearance` with `min`. Verify with unit tests: a pattern-assigned net passes, a net left in Default at 0.25 mm fails naming the constraint and the net (AC-24.17).

## 5. Pipeline (`src/commands/create.ts`)

- [x] 5.1 Route step after a successful layout-draft attempt (D6). Order: unavailable → record and label; net-class gap → failed attempt naming the constraint; otherwise route. On full success write, DRC and commit; on partial or failure write nothing and pass the nets left as the cause. Verify with pipeline tests using the fake router: full route completes the stage (AC-24.10, AC-24.12); a failing placement never routes (AC-24.11); `partial.ses` leaves the board byte-identical to the placed commit and the next prompt names the two connections (AC-24.13); exhausted attempts end on the last verified board (AC-24.14).
- [x] 5.2 Completion. `layoutDraftGap` requires zero unrouted when the router is available, and when it is unavailable requires a Draft quality that states the reason (matched against the reason text). Verify: AC-24.15 and AC-24.16 with discovery stubbed to "no Java".
- [x] 5.3 Stage prompt (D10): remove the hand-routing instruction and describe placement, outline and net classes, the route step, and `auto_route`. Verify: the prompt snapshot test is updated, and no prompt text asks the agent to write `(segment`.

## 6. Agent tool and metadata

- [x] 6.1 `auto_route` tool (D7): `requiresUnlock: true`, registry hint, board snapshot, `markTouched`, invalidate the last DRC, write nothing on error. Verify with handler tests: absent when locked (AC-24.21); a move then `auto_route` writes, touches the board, and `finish` waits for `run_drc` (AC-24.22); with no Java the board hash is unchanged and the hint is returned (AC-24.23).
- [x] 6.2 Rollback. Verify: a loop test where `auto_route` wrote and the run then fails ends with the board byte-identical to its start (AC-24.24).
- [x] 6.3 Router records in `src/agent/runmeta.ts` for both the step and the tool. Verify: the stage run's metadata holds one record with all fields (AC-24.25).

## 7. CLI

- [x] 7.1 `doctor`: a router section with `pcbnew` Specctra support, Java version and jar presence, each with an install hint, marked optional. Verify: a test with Java stubbed missing gets the report, and the exit code is unchanged (AC-24.26).
- [x] 7.2 `check` never routes. Verify: a static walk of everything reachable from `src/commands/check.ts` finds no import of `src/routing-engine/` (`test/routing-engine-boundary.test.ts`), and `check` on `placed` leaves the board's bytes unchanged and prints the unrouted count (`test/routing-route.test.ts`) (AC-24.27).
- [x] 7.3 Config keys `router.engine` (default `freerouting`, naming the adapter), `router.freeroutingJar`, `router.threads`, `router.maxPasses` and `router.timeoutSec`, with defaults (D9), documented in `.copperhead/README.md` scaffolding. Verify: the config schema test is updated.

## 7a. Route command

- [x] 7.4 `copperhead route [--write] [--json]` (`src/commands/route.ts`): the same gate and write rule as `auto_route`, exit 0 for a full clean route and 2 when no router can run. copperbench's router track drives it. Verify: `test/route-command.test.ts` covers reporting without writing, `--write`, a partial route, no router, and no board (AC-24.28).

## 8. Spec and docs

- [x] 8.1 SPEC.md: amend §1.2 (routing delegated to an external engine, never built in), §2.5 First-draft layout (route step, gate, labelled degrade), §4.2 tool table (`auto_route`, `record_constraint` fields), §5 config, and §10 Non-goals. Add an AC-24 block mirroring the delta scenarios one for one (renumber if #497 lands AC-23 differently). Verify: `openspec validate add-autoroute-stage --strict` passes, and every AC-24.x in SPEC.md appears in at least one delta scenario.
- [x] 8.2 README: router install (Java, Freerouting jar, the config key), the GPL-3.0 note, and that routing is optional. Verify: the README quickstart still works with no router installed.

## 9. Measurement

- [ ] 9.1 With a router installed, rerun the planned EDA Bench baseline (the 7 cheapest tasks) for the two copperhead configurations in #541, before and after this change. Report per task the score, the caps that fired, unrouted connections and the DRC result in the PR. Verify: the table is posted on #541.

- [x] 9.2 Routing survey: strip and re-route the copperhead org's boards (its own designs and the example-boards mirror), compare each with its maker's routing (completion, DRC, track length, vias, time), and publish the table and renders in the docs. Verify: the page builds and every number on it comes from a run's output.

## 10. Routing within a run (#590)

- [x] 10.1 `auto_route` refuses while the run's edits have added DRC findings against the board at the start of the run, silkscreen and footprint-intrinsic findings aside, without running the router (AC-24.31). Verify: a test moves R1 onto R2 and calls `auto_route`; the router is not called, the board is unchanged and the run records `blocked`.
- [x] 10.2 `auto_route` removes copper added since the start of the run when it adds DRC findings of its own, and routes again without it (AC-24.32). Verify: a test routes the fixture, moves U1, and calls `auto_route` with a real Freerouting session for the moved board; the result has no dangling, shorting or clearance finding and nothing unrouted.
- [x] 10.3 The splice names existing copper that came back on another net (AC-24.32). Verify: a splice test re-nets a fixed segment in the import and checks the message.
- [x] 10.4 The prompts and the tool description say to route a finished placement, and that the pipeline routes after `finish`. Verify: offline suite.

## 11. One router run per layout-draft attempt

- [x] 11.1 A run can withhold tools by name, each with a reason (`RunOptions.withheldTools`): the registry never lists a withheld tool, whatever its gate, a skill that needs one is absent too, and a call to one returns the reason without dispatching (AC-24.33). Verify: `test/withheld-tools.test.ts` unlocks edits in a run that withholds `auto_route`; every tool list the provider sees lacks it while `move_footprint` appears, the call answers with the reason, and the board is unchanged.
- [x] 11.2 The workflow prompt and the undispatched-calls notice name a withheld tool for what it is: left out of the tools that unlock, never "call auto_route", and never sent back to `propose_change` (AC-24.33). Verify: the same file checks `buildSystemPrompt` and `renderUndispatched` with and without it.
- [x] 11.3 `create` withholds `auto_route` from layout-draft, and its stage prompt, routing note and no-progress failure stop telling the agent to call it (AC-24.33, design D6, D10). Verify: `test/create-layout-draft.test.ts` checks the stage's run options and prompt.
- [x] 11.4 A text-protocol reply (`claude-code:`, `cursor:`) whose only call names a withheld tool parses to no call, so the loop answers it with the withheld reason, not the provider's nudge to call `propose_change` (AC-24.33, review of #704). Verify: `test/withheld-tools.test.ts` drives `runAgentLoop` with replies parsed by `parseToolCalls`, a lone `auto_route` call and one beside `read_file`, and each next turn reads the reason.
- [x] 11.5 The withheld reason follows this machine's router, as the routing note does: with none, the agent hears that the board stays unrouted, not that the pipeline routes it. A route that connects nothing reaches the next attempt naming what is left, and never `auto_route` (AC-24.33, AC-24.13, review of #704). Verify: `test/create-autoroute.test.ts` checks the reason with and without a router, and the no-progress failure in the next attempt's prompt.

## Workflow follow-up

- Close #328 and #252 against this change once it is merged (the boundary decision is recorded in design D1/D2).
- Archive with `/opsx:archive` after implementation.
