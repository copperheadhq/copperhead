# Proposal: add-autoroute-stage

## Why

Issue #541 (follows #252 and #328): `create` never finishes routing. The layout-draft stage tells the agent to "route power and short critical nets; leave the rest as ratsnest", and no code anywhere writes a track or via. A routed net exists only if the model hand-writes `(segment …)` s-expressions from coordinates it cannot see. Every board `create` makes therefore reaches the outputs stage with unrouted connections, and the stage-6 agent rightly refuses to fabricate it (#328). External results agree that the model is the wrong tool for this job. On PCBWorld's hard set of real KiCad boards, Freerouting fully routed 0.78 of them and both LLM agents routed none. EDA Bench caps a task's score at 0.05–0.15 when its interfaces are unrouted.

Placement is a judgement the agent can make with rules and intent. Routing is a geometric search that a deterministic engine does better. This change hands routing to a local autorouter, keeps the agent on placement and routing intent, and keeps both invariants: the edit is spec-gated in, and the result is verified by DRC on the way out.

## What Changes

- **A routing engine in its own folder, behind one public API** (`src/routing-engine/index.ts`), the same structure #542 gives the schematic engine:
  - Code outside the folder imports only `index.ts`, and a boundary test enforces it.
  - Inside, the router itself is an adapter behind a Specctra DSN/SES interface. Freerouting is the first adapter; another router or a TypeScript DSN emitter can be added without touching callers.
  - The engine is LLM-free and network-free, and is guarded like the schematic engine.

  It works on a scratch copy of the board placed beside copies of the project's `.kicad_pro` and `.kicad_dru`:
  - Export the board to Specctra DSN through the headless `pcbnew` module (`ExportSpecctraDSN`), run Freerouting headless on the DSN, and import the SES (`ImportSpecctraSES`).
  - Splice only the new `segment`, `arc` and `via` spans back into the original board text. Every other byte stays as it was, the same pattern the zone filler uses (#494).
  - Refill the pours, then verify the spliced board by reading it back through KiCad.
  - The router returns text and never writes the design file itself.
- **Router discovery and a typed "unavailable" result.** The router looks for a `pcbnew` that imports (KiCad's bundled Python first), a Java runtime, and a Freerouting jar named by config or the environment. If any is missing, it raises `RouterUnavailableError`, which names the missing piece and how to install it. `copperhead doctor` reports the same check. Freerouting is GPL-3.0 and is never vendored: the user installs it, and copperhead runs it as a separate process.
- **Layout-draft routes after placement.** Once the agent's placement attempt passes its DRC, the pipeline runs the router once:
  - When the router is available, the stage completes on a route that adds no DRC finding: fully routed, or partially routed with `## Draft quality` stating the unrouted count and naming each connection left. If routing fails, connects nothing while leaving connections unrouted, or adds a DRC finding, the board goes back to the pre-route board and the agent gets the router's report for a repair cycle.
  - When the router is unavailable, the stage degrades with a label: it keeps today's ratsnest behaviour, and `## Draft quality` must name the reason and the install hint.
  - The stage prompt stops asking the agent to hand-route. Its job becomes placement, the outline, and turning the design's width and clearance constraints into net-class rules the router honours.
- **An `auto_route` agent tool**, spec-gated and absent until edits unlock, like `fill_zones`. It runs the same router on the configured board, so an agent in a `do` run or over MCP can re-route after moving parts. `create`'s layout-draft agent does not get it: the pipeline's route after `finish` is that stage's only router run (AC-24.33). It records the board as touched, so `finish` still needs a passing `run_drc`.
- **A `copperhead route` command.** It routes the configured board from the command line, LLM-free and network-free, and writes the board only with `--write` and only when the route adds no DRC finding. With `--json` it prints the outcome, the unrouted counts, the copper added and the router identity, and its exit code is 0 for a full, clean route and 2 when no router can run. copperbench's router track drives it.
- **Routing quality that DRC does not judge.** These were found by comparing routes with the published routing of real boards (the routing survey):
  - Inner layers that are mostly pour cost more to route on.
  - Pads' own clearances reach the router.
  - Power nets left in the Default class are routed wider, within their pads (AC-24.29).
  - Ground pours are stitched across layers with a grid of vias, and pieces of pour touching nothing are joined (AC-24.30).
  - Thermal pads the route starves get repair vias, or one more router pass.
- **Constraints reach the router.** Net-class track width and clearance set in the project's `.kicad_pro` (and custom rules in `.kicad_dru`) are what the DSN export carries. A width constraint recorded in the registry and assigned to a net must appear as that net's net-class width before the router runs. This closes #328's B-21 gap, where a clean DRC said nothing about a 3 A net's width.
- **Pinned, recorded router runs.** The Freerouting version, thread count, pass limits and DSN/SES hashes are recorded in the run metadata, so a resumed or replayed run is explainable.
- **The spec text says routing is delegated.** SPEC §1.2 ("Not an autorouter … routing stays human or delegated"), the First-draft layout Routing bullet, and §10 Non-goals are rewritten to match. `check` stays LLM-free and network-free and never runs the router.
- **Measurement, not a gate.** A task reruns the planned EDA Bench baseline (7 tasks) after the change and reports per-task score, score caps that fired, unrouted connections and the DRC result.

Out of scope:
- An in-process TypeScript DSN emitter or a circuit-json router (the tscircuit path, #231). The SWIG path is the first adapter, and the boundary allows a second one.
- Differential-pair length tuning.
- Cloud routers.
- A coded fab routing-completeness gate (`add-fab-release-gate` task 1.1).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `kicad-tooling`: a board router that runs an external autorouter on a scratch copy with the project's rules and splices only new copper into the board text, plus a typed unavailable result.
- `create-pipeline`: layout-draft routes after placement. When a router is available, it completes on a route that adds no DRC finding, with a partial route's unrouted connections named in Draft quality; when one is not, it degrades with a label.
- `agent-core`: a spec-gated `auto_route` tool, which a run can withhold (`create` withholds it from layout-draft), and router runs recorded in the run metadata.
- `cli-surface`: `copperhead route`; `doctor` reports router availability; `check` never routes.
- `docs-memory`: `record_constraint` takes an optional `kind` (`track-width`, `clearance`) and `nets`, so a layout budget names the nets it binds and can be checked against net-class rules.

## Impact

- **New:** `src/routing-engine/`:
  - `index.ts`: the public API.
  - `route.ts`: the orchestration of design D2.
  - `discovery.ts`: interpreter, Java and router discovery.
  - `specctra.ts` and `specctra-helper.py`: DSN/SES through KiCad's own Python; the helper ships with the package, takes only arguments, and makes no network access.
  - `splice.ts`: the copper splice.
  - `adapters/freerouting.ts`: the first router adapter.
  - `netclass.ts`: layout budgets against net classes.
  - `test/routing-engine-boundary.test.ts`, and a harness for the helper under KiCad's Python (`test/routing-helper.test.ts`).
- **New outside the engine:**
  - `src/commands/route.ts`: `copperhead route`.
  - `src/commands/layout-route.ts`: the layout-draft route step.
  - `src/capabilities/route.ts`: the `auto_route` tool.
  - `src/memory/changelog.ts`: the CHANGELOG writer, shared by the agent loop and the route step.
- **Moved:** `uuidv5` goes to `src/util/uuid.ts`, shared by the schematic emitter, board populate and the copper splice (follows the #542 review).
- **Depends on #542** for the `src/schematic-engine/` pattern. If #542 has not merged when this is implemented, the routing engine still follows the same rules on its own.
- **Changed:**
  - `src/capabilities/handlers.ts`, `index.ts`: the `auto_route` tool.
  - `src/commands/create.ts`: the route step, the stage prompt, and the completion gap.
  - `src/commands/doctor.ts`.
  - `src/agent/runmeta.ts`.
  - `src/config.ts`: `router.engine`, `router.freeroutingJar`, `router.maxPasses`, `router.threads`, `router.timeoutSec`, `router.groundVias`, `router.groundViaPitchMm`, `router.powerWidths`.
  - `src/cli.ts`: the `route` command.
  - `src/memory/constraints.ts` and the `record_constraint` schema: optional `kind` and `nets`.
- **SPEC.md:** §1.2, §2.5 First-draft layout, §4.2 tool table, §5 config, §10 Non-goals, and a new AC-24 block. (AC-23 is claimed by open PR #497.)
- **Runtime dependencies (optional, user-installed):** the Java runtime the Freerouting jar needs (Java 25 for 2.6.0) and the jar. Without them, behaviour is today's, with a label.
- **Tests:**
  - Splice unit tests on recorded DSN/SES fixtures, which need no Java or KiCad.
  - A fake router binary for the pipeline paths (success, partial, failure, unavailable).
  - A live test, run only when `COPPERHEAD_TEST_ROUTER=1`, that routes the open-key fixture.
- **Cost:** one router run per layout-draft attempt, seconds on small boards and minutes on large ones. Repairs can add up to three more runs. The router's runs share `router.timeoutSec`; exporting, DRC and refills come on top.
