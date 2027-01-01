# copperhead — Technical Specification

**Cursor for circuit boards.** An AI agent that designs, documents, and validates real PCBs from a prompt, working directly on existing KiCad repositories.

License: Apache-2.0 · Runtime: Node.js ≥ 20 · Language: TypeScript

**copperhead is open source.** The entire tool — agent core, prompts, tools, viewer — is public under Apache-2.0, developed in the open on GitHub with public issues and PRs. It builds exclusively on an open stack (KiCad, kicad-cli, OpenSpec) and produces open, inspectable artifacts: every design decision, constraint, and rationale it writes is plain markdown and JSON in the user's own repo — no proprietary formats, no lock-in, no black box. The same commitment that puts every copperhead hardware schematic in public applies to the tool that designs them. Open source is also the distribution strategy — hardware engineers trust what they can inspect. (Commercial layer, later: hosted agent for private repos; the open core stays complete and usable forever.)

---

## 1. Product definition

### 1.1 What it is

An AI product-development agent for hardware: from a product brief to manufacturable files, firmware, and a build plan. Two modes:

**Mode A — Designer (`copperhead create`).** Input: a product description, requirements, and constraints in natural language. The agent runs the full design pipeline: spec → architecture → part selection → schematic → layout intent → verification → output package.

**Mode B — Co-designer (`copperhead do`).** Operates on an existing KiCad repository the way a coding agent operates on a codebase (the core loop, §4). Mode A is Mode B run repeatedly against a growing repo — same loop, same tools, same verification.

The agent:

- Reads and edits real `.kicad_sch` and `.kicad_pcb` files (s-expression text format)
- Maintains a set of markdown design docs ("docs-as-memory") that describe the design's intent, constraints, and rationale
- Propagates any change across every artifact that references it (schematic, BOM, pinout, docs)
- Verifies its own work by running `kicad-cli` ERC/DRC and iterating until checks pass
- Records a one-line rationale next to every decision so future changes don't silently undo past reasoning

### 1.2 What it is not

- Not an autorouter (Quilter/DeepPCB territory) — routing stays human or delegated: copperhead never implements its own router; `create` and `auto_route` delegate to an external engine (Freerouting first) behind the routing engine's DSN/SES boundary (AC-24)
- Not a new editor (Flux territory) — no walled garden; the user's KiCad install remains the editor
- Not the engineer of record — human signs off; the agent must never claim a design is fab-ready beyond "ERC/DRC clean"

### 1.3 Core invariants

1. **Nothing starts without a spec.** The agent cannot touch a KiCad file until a validated OpenSpec proposal exists for the change (`openspec validate --change <id>` passes). The edit tools (`edit_file`, `write_file`) are hard-locked — not prompt-discouraged, but unavailable in the tool list — until the proposal validates. Every edit is therefore traceable to a documented intent.
2. **Nothing is "done" until the tools agree.** Every mutation of a KiCad file must be followed by an ERC (schematic) or DRC (board) run before the agent reports success. If violations exist, the agent reads the report and fixes them or explains why it cannot.

Spec-gated in, verification-gated out: the design can't drift from its requirements, because drift is a build failure.

---

## 2. Architecture

```
┌────────────┐   prompt    ┌─────────────────────────────┐
│  CLI (cmd)  ├────────────►│        Agent core           │
└────────────┘             │  provider-agnostic LLM loop │
                           │ (OpenAI / Claude / Codex)  │
                           └──────┬──────────────────────┘
                                  │ tool calls
              ┌───────────────────┼───────────────────────┐
              ▼                   ▼                       ▼
      ┌──────────────┐   ┌──────────────┐        ┌───────────────┐
      │  File tools  │   │ KiCad tools  │        │  Memory tools │
      │ read/write/  │   │ erc / drc /  │        │ design docs   │
      │ edit/search  │   │ export-svg   │        │ load/update   │
      └──────┬───────┘   └──────┬───────┘        └──────┬────────┘
             ▼                  ▼                        ▼
        .kicad_sch /       kicad-cli               docs/*.md
        .kicad_pcb         (subprocess)            BOM, pinout…
```

### 2.1 Repo layout (this project)

```
copperhead/
├── src/
│   ├── cli.ts              # entry: commander-based CLI
│   ├── agent/
│   │   ├── loop.ts         # tool-use loop, turn budget, retry
│   │   ├── providers/
│   │   │   ├── openai.ts   # GPT-5 via OpenAI SDK (tool calling)
│   │   │   ├── anthropic.ts# Claude via Anthropic SDK
│   │   │   └── codex.ts    # local Codex CLI via official SDK + saved login
│   │   ├── prompts.ts      # system prompt + task templates
│   │   └── tools.ts        # tool schemas + dispatch
│   ├── kicad/
│   │   ├── cli.ts          # kicad-cli wrapper (erc, drc, export svg)
│   │   ├── sexp.ts         # minimal s-expression reader (validation only)
│   │   ├── report.ts       # ERC/DRC .rpt / JSON parser → structured violations
│   │   ├── draft/          # deterministic drafting engine: IR → placement → routing → emission
│   │   ├── legibility.ts   # drawing-quality checker (read-only, no subprocess)
│   │   └── score.ts        # quantitative sheet score: metrics, weights, composite
│   ├── pcb-ir/             # RFC 11 layout records: types generated from the vendored
│   │   │                   #   schemas, canonical form + content hashes, placement diff,
│   │   │                   #   text view, board text (read-only)
│   │   └── schemas/rfc11/  # the RFC 11 JSON Schemas, vendored unchanged
│   ├── memory/
│   │   ├── scaffold.ts     # `init`: generate docs skeleton from schematic
│   │   └── drift.ts        # doc-vs-schematic consistency checker
│   ├── viewer/             # Phase 2
│   │   ├── server.ts       # express + ws, serves live board view
│   │   └── watch.ts        # chokidar watcher → re-export SVG → ws push
│   └── util/
├── test/
│   └── fixtures/           # tiny known-good KiCad project for tests
├── docs/                   # this spec, architecture notes
├── package.json            # bin: { "copperhead": "dist/cli.js" }
├── tsconfig.json
├── .env.example            # OPENAI_API_KEY= / ANTHROPIC_API_KEY= / CLAUDE_CODE_OAUTH_TOKEN=
└── LICENSE                 # Apache-2.0
```

### 2.2 Target repo layout (user's hardware project)

`copperhead init` establishes/expects this convention:

```
their-board/
├── hardware/
│   ├── <name>.kicad_pro
│   ├── <name>.kicad_sch    # possibly hierarchical, multiple sheets
│   └── <name>.kicad_pcb
├── docs/
│   ├── SPEC.md             # what the device is; top-level constraints & budgets
│   ├── parts.intent.json   # parts manifest (create): refdes, verified lib_id, footprint, MPN, group, rationale
│   ├── BOM.md              # every part: refdes, MPN, value, package, WHY chosen (rendered from the manifest when one exists)
│   ├── PINOUT.md           # MCU pin assignment table + strapping/RTC notes
│   ├── SUBSYSTEMS.md       # per-sheet values & reasoning (regulator, charger…)
│   ├── BRIEF.sha256        # originating brief path + SHA-256; created on first successful spec-seed run, preserved thereafter
│   └── LAYOUT.md           # placement/routing intent: keepouts, pours, ESD placement
└── .copperhead/
    ├── config.json         # paths, model, budgets (see §5)
    ├── cache/              # library lookups keyed by file mtime (gitignored, disposable)
    └── runs/               # transcript of each `do` run (audit trail)
```

---

## 2.5 End-to-end I/O contract

### Inputs (Mode A)

```
copperhead create --brief brief.md
```

`brief.md` — the product brief, free-form markdown:

- **What it is:** "a pocket-size Morse key that types into any device as a Bluetooth keyboard"
- **Requirements:** features, interfaces (USB-C, BLE), user interactions
- **Constraints:** power budget, size envelope, unit cost target, battery life, cert targets
- **Preferences:** MCU family, connector types, no-go parts, assembly method (hand-solder vs SMT fab)

Anything unstated → the agent proposes defaults in SPEC.md and flags them `ASSUMED` for review. Ambiguity resolution is interactive: the agent asks up to N clarifying questions before starting (configurable, 0 for demo mode).

### Outputs (the deliverable package, `outputs/`)

| Artifact | Format | Produced by |
|---|---|---|
| Design docs | SPEC/BOM/PINOUT/SUBSYSTEMS/LAYOUT.md | agent (§2.2) |
| Schematic | .kicad_sch | agent edits, ERC-clean |
| Board | .kicad_pcb | agent edits, DRC-clean |
| **Gerbers + drill** | .zip (per JLC/PCBWay profile) | `kicad-cli pcb export gerbers/drill` |
| **Board outline / enclosure ref** | .dxf, .step | `kicad-cli pcb export dxf/step` |
| **Renders** | .svg (sch + pcb), 3D .png | `kicad-cli export svg`, pcb render |
| **BOM for ordering** | .csv (refdes, MPN, qty, vendor links) | generated from BOM.md |
| **Firmware scaffold** | src/ (per MCU HAL: ESP-IDF / Zephyr / Arduino) | agent, compiles clean |
| **Pin map header** | pins.h — generated from PINOUT.md, single source of truth | drift-checked |
| **Dev plan** | DEVPLAN.md: bring-up steps, test points, what to meter first, risk list, prototype order plan | agent |

Firmware scope: scaffold + pin definitions + driver stubs + one working happy-path (e.g. key press → BLE HID report). "Compiles clean against the vendor toolchain" is the verification gate — same philosophy as ERC/DRC: nothing is done until the toolchain agrees. A board with nothing programmable on it has no firmware: when every schematic symbol comes from a stock non-programmable KiCad library, `firmware/README.md` opening `# No firmware` and saying why stands in for the scaffold (AC-15.45).

### The pipeline (Mode A internally)

**Run-to-completion guarantee:** once `create` starts, it always finishes with the complete output package. Gates are *quality checks the agent must satisfy*, not stops that wait for a human. By default the pipeline is fully autonomous: unstated decisions get `ASSUMED` flags, imperfect layout gets the `Draft quality` label, and the run ends with gerbers, firmware (or, on a board with nothing programmable, a `firmware/README.md` saying why there is none), renders, and DEVPLAN.md on disk — an end product, reviewable as a whole. `--interactive` turns the two human gates (spec approval, pre-export review) back on for users who want them.

**The two stops:** a footprint that is not installed on the machine stops the run for the user (#314): no model turn can install a library, and a substitute package is surrogate geometry on a board that claims to match its schematic. `create` checks every BOM.md footprint before the schematic stage and again when it populates the board, exits non-zero naming each missing part and how to install it, and resumes where it stopped once the library is added. copperhead never downloads parts. A verified constraint conflict stops the run for a decision (AC-18): when a stage refuses with a `blockers` entry naming a key the constraint registry holds, no retry and no supervisor call follow. `create` prints a decision block naming the constraint, its required value, the failing candidate, the attempt and the document the constraint was recorded from, with the two ways forward (revise the constraint and its source, or name a compliant part in the brief or SUBSYSTEMS.md), appends it to the attempt's `summary.md`, exits non-zero with the completed stages still committed, and resumes at that stage on the next run. A claim naming an unregistered key is prose, never a stop.

```
brief.md
  → SPEC.md (budgets, ASSUMED flags)          [gate: spec is self-consistent]
  → architecture (block diagram in SUBSYSTEMS.md)
  → part selection (parts.intent.json → draft_bom → BOM.md)  [gate: manifest validates, BOM.md is its render]
  → footprint check (every BOM footprint installed, else stop for the user)
  → schematic, sheet by sheet                  [gate: ERC after every sheet]
  → board populate (deterministic, see below)
  → first-draft layout (see below)             [gate: board matches schematic, DRC]
  → outputs package                            [gate: all exports succeed]
  → firmware scaffold                          [gate: build passes, or no programmable part]
  → DEVPLAN.md
```

Each stage is a `do`-loop run with a stage-specific prompt. State lives in the repo (docs + files), so `create` is resumable: kill it at any stage, re-run, it continues from the docs.

### First-draft layout (explicitly non-optimal, explicitly useful)

The agent produces an **initial placement and routing plan** — correct, not optimal — and says so:

- **Populate (deterministic, before the agent):** the schematic's KiCad netlist drives it. Every part's footprint resolves by its exact `Lib:Name` id through the project `fp-lib-table`, the user's global `fp-lib-table`, then the stock install, and never falls back to a similar package. The library `.kicad_mod` is copied onto the board by anchored text edits: refdes, value, uuid, position, schematic link, and pad nets change, and pad geometry stays byte-for-byte. A footprint's own zones (an ESP32 module's antenna keepout), which a board stores in board coordinates, move with it. Parts are packed on a grid inside the outline, which grows (roughly square) if they don't fit; an outline populate cannot resize (not a single rectangle) must hold every packed part inside its real shape, cutouts included, or the run stops. The board is written only after KiCad loads it, and must then pass DRC before the agent's first turn. The populated board is the stage's own mutation: the agent's run counts it as touched, so finishing needs a passing DRC on it, each retry starts from the last verified board (the board an attempt committed when it still matches the schematic, else the pre-stage board, re-populated), and a stage that does not complete puts back the last verified board (the pre-stage board, or the board an attempt committed). The scaffold project allows 0.2 mm holes, so stock QFN thermal vias pass DRC, while a custom rule holds the vias layout adds to a 0.3 mm drill. The agent then moves footprints; it never authors them.
- **Placement:** rule-driven, from LAYOUT.md intent: connectors on edges, decoupling caps at their IC pins, ESD at connectors, antenna keepout honored, crystal next to MCU, user-facing parts (buttons, LEDs) where the brief puts them. Written as actual coordinates into the .kicad_pcb.
- **Routing:** delegated, never hand-written by the model (AC-24). The agent places parts and turns width and clearance budgets recorded with `nets` into the project's net classes; once its placement passes, the pipeline routes the board with the configured autorouter (Freerouting: DSN export through KiCad's own pcbnew, a headless router run, the SES imported on a scratch copy) and splices only the new tracks and vias into the board, keeping every other byte. With a router available the stage completes on a route that adds no DRC finding, fully routed or partial, and a partial route's Draft quality states the unrouted count and names each connection left; a route that adds a finding, or connects nothing while connections are left unrouted, goes back to the next attempt naming what is left; with none (no Java, no router jar, no pcbnew) the board stays as ratsnest and Draft quality must say "router unavailable", why, and the unrouted count. Differential pairs are routed, not length-tuned, and Draft quality says so. Every routed net must pass DRC; nothing hand-wavy. A pour (zone) the agent adds is an outline only: `run_drc` fills every pour on a board the run changed with KiCad's own filler and the project's rules, and fill data is never hand-written (AC-22).
- **Honesty gate:** LAYOUT.md gets a `## Draft quality` section auto-written by the agent, listing exactly what is fine (budgets, keepouts, DRC-clean) and what a human or a specialist tool (Quilter, autorouter) should redo before fab. Non-optimal is acceptable; unlabeled non-optimal is not.
- **Positioning:** this makes layout tools *complements, not competitors* — copperhead produces the DRC-clean draft and constraints file they optimize from.

Delta 4 framing: a first-draft board that passes DRC in an hour vs. a blank canvas that takes a specialist a week. Optimization is iteration; the blank canvas was the bottleneck.

## 2.6 OpenSpec integration — the documentation layer

copperhead adopts [OpenSpec](https://github.com/Fission-AI/OpenSpec) (spec-driven development framework, Node ≥ 20 — same runtime) as the user-facing docs/change-management layer on top of the design docs.

### Two-tier memory model

| Tier | Location | Owner | Contents |
|---|---|---|---|
| **Spec tier (OpenSpec)** | `openspec/specs/` | user-reviewable truth | Requirements & scenarios per capability: power, connectivity, ui, enclosure, firmware. What the product must do and under what constraints |
| **Design tier (copperhead)** | `docs/` + `.copperhead/` | agent working memory | How it's achieved: BOM rationale, pinout, subsystem values, layout intent — plus the machine-readable constraint memory (below) |

### Constraint memory

The agent maintains `.copperhead/constraints.json` — a live, machine-readable registry built **simultaneously with the docs**: every time a constraint is stated (brief), assumed (flagged `ASSUMED`), or discovered (datasheet), it lands in both the human doc and the registry in the same tool turn:

```json
{
  "power.sleep_current_uA":  { "max": 25,  "source": "openspec/specs/power/spec.md#R2",
                               "affects": ["U2", "R7-absent", "GPIO-pullups"] },
  "rf.antenna_keepout_mm":   { "min": 5,   "source": "docs/LAYOUT.md", "affects": ["zone:top"] },
  "pins.strapping":          { "forbidden": ["GPIO0","GPIO3","GPIO45","GPIO46"],
                               "source": "esp32-s3 datasheet §2.4" }
}
```

Loaded into every run's system prompt; `check` validates the design against it mechanically where possible (leakage sums, keepout geometry, forbidden pins). The `affects` field is what makes propagation reliable — change a constraint and the agent knows exactly which parts to revisit.

An `affects` item that targets an artifact that does not exist yet (schematic, board, or BOM recorded before their pipeline stage) opens no revisit obligation at record time — it is marked `deferred` in the registry instead, and the obligation re-opens automatically at the start of the first run where the artifact exists. This keeps early docs-only stages from burning turns on ceremonial "not yet created" resolutions without losing the reconciliation guarantee: the revisit still happens, at the moment it can actually change the design.

### Change workflow (OpenSpec propose → apply → archive)

- `copperhead do "<request>"` first generates `openspec/changes/<id>/` (proposal.md, spec deltas, tasks.md), then implements against it; the ERC/DRC-clean commit archives the change. Every hardware change gets a paper trail: *why → what spec changed → what files changed → verification result*
- `copperhead create` seeds `openspec/specs/` from the brief as stage one — requirements with scenarios ("Given the device sleeps, when idle 1 year, then battery ≥ 20%") become the testable source that SPEC.md budgets derive from
- In `--interactive` mode, the human approves the proposal; in autonomous mode it's written and auto-approved with an `AUTO` marker — reviewable after the fact, never lost
- `openspec validate` runs inside `copperhead check`

### Trigger mechanics

OpenSpec is never user-triggered; copperhead drives it as subprocess tools (same pattern as kicad-cli):

| When | copperhead runs | Effect |
|---|---|---|
| `init` / `create` start | `openspec init` (once) | Scaffolds `openspec/`; agent seeds `specs/` from the brief |
| `do` — plan step | agent writes `openspec/changes/<id>/`, then `openspec validate --change <id>` | **Edit tools stay locked until the proposal validates.** The plan step *is* the proposal |
| `do` — after ERC/DRC pass + commit | `openspec archive <id>` | Deltas merge into `specs/`; change record closed by the same code path that committed |
| `check` | `openspec validate` | Part of the standard gate set |
| `--interactive` only | pause after proposal validation | Human y/n before edits unlock — the single manual trigger |

This kills the last "docs drift" failure mode: requirements (openspec) → budgets (SPEC.md) → constraints (constraints.json) → design (KiCad) form a chain where every link is checked by tooling, not memory.

## 3. CLI surface (Phase 1)

```
copperhead [repl] ["<change request>"] [--model …] [--allow-dirty]
    Interactive agent shell (default when no subcommand is given).
    Claude Code–style prompt loop on a TTY: each line runs one
    `do`-equivalent change (same gates, including the AC-3.8 dirty-tree
    refusal and the same off-by-default `--allow-dirty` escape hatch),
    then returns to the prompt.
    Slash commands: /help, /demo, /examples, /status, /check, /parts, /nets,
    /explain, /bom, /sync, /drift, /constraints, /openspec, /config, /git, /runs,
    /last, /model, /version, /clear, /quit. Inspect commands are verify-only (no LLM
    resolve / create). An optional first request runs before the loop. Non-TTY
    without a request refuses and points at `copperhead do`. With no model
    configured anywhere, a TTY session offers an interactive picker (also
    reachable later via /model). Session output mirrors to
    `.copperhead/runs/repl-<ts>.log` with AC-4.1 redaction applied.

copperhead demo [--tour] [--model …] [--dir <path>]
    Print a short tour of what the agent does (`--tour`), or scaffold
    `demo-runs/usb-c-breakout/` and run the create pipeline against the
    packaged USB-C power breakout brief (same as `npm run demo:simple`).

copperhead create --brief brief.md   # Mode A: full pipeline (§2.5)
copperhead init [--path hardware/]
    Detect .kicad_sch/.kicad_pcb, parse symbols/footprints/nets,
    generate docs/ skeleton pre-filled with the real BOM and pinout
    extracted from the schematic. Idempotent; never overwrites
    hand-edited docs without --force.

copperhead draft schematic [--json]
    Deterministically draft the schematic from its declared intent
    (schematic.intent.json): the engine computes every coordinate, wire,
    label, power symbol, and group box. No LLM, no network. Exits non-zero
    with numbered findings on a refused intent and writes nothing.

copperhead export bom --supplier jlcpcb|digikey|mouser [--boards N] [--spares PCT]
                      [--include-unverified] [--allow-incomplete] [--json]
    Supplier order file from the parts manifest (BOM.md when there is
    none). No LLM, no network. A version 2 manifest is gated on part data:
    errors always refuse; missing required fields refuse unless
    --allow-incomplete, which warns per gap. See AC-19.10 and AC-19.16-19.29.

copperhead parts import [--dry-run] [--force] | parts check | parts render | parts schema
    The structured parts manifest: convert BOM.md or a version 1 manifest to
    version 2 (orders unchanged, backups kept), list part-data errors and
    gaps (exit 1 while any remain), re-render BOM.md, print the JSON Schema. No LLM, no network.

copperhead score schematic [--json]
    Quantitative drawing-quality score for the sheet: per-metric breakdown,
    weights, contributions, and the composite. Advisory only — the exit code
    is 0 regardless of the composite. No LLM, no network.

copperhead do "<change request>" [--model codex|gpt-5|claude] [--max-turns N]
    The core loop. See §4.

copperhead skill list
    Print registered skills and whether each is available. LLM-free, network-free,
    and does not create a run transcript/directory.

copperhead skill run <name> [--scope power|all] [--model …]
    Run a skill (currently `generate-report`) via the nested sub-run. Needs a
    model, same as `do`. Does not snapshot or commit.

copperhead check          (alias: copperhead verify)
    Run ERC + DRC + doc-drift check; exit non-zero on violations.
    No LLM calls. Usable as CI step / pre-commit hook.

copperhead sync [--dry-run]
    Verify the entire design state for inconsistencies — doc tables vs
    schematic, constraints.json vs docs and openspec specs, PINOUT.md vs
    pins.h, DECISIONS/CHANGELOG coverage — then resolve the drift via a
    spec-gated agent run (same gates as `do`). Truth precedence: KiCad
    files are ground truth for as-built facts; openspec specs and SPEC.md
    budgets are ground truth for requirements. An inconsistency that
    implies a requirement violation is flagged for the human, never
    silently rewritten. `--dry-run` prints the full inconsistency report
    and writes nothing. Idempotent: a second run finds nothing to do.

copperhead mcp [--repo <path>]            # EXPERIMENTAL
    Serve the gated pipeline to MCP hosts over stdio as five opaque,
    outcome-level tools (copperhead_check / _do / _sync / _init / _doctor).
    No file-edit, raw-KiCad, or partial-loop tool is exposed, so a host
    agent cannot skip spec-gating or verification by any sequence of
    calls; every mutating tool runs the same loop the CLI runs. The
    surface declares a `0.` protocol major and is unstable: tool names,
    inputs, and result shapes may change in any release. stdio only — the
    server opens no network transport, and LLM calls happen exactly where
    the CLI already makes them.

copperhead review [design] --out <dir> [--source …] [--fab …] [--fab-profile <file>]
                  [--domains P,M,S,F,L,R,G,B] [--parallel n] [--resume]   # EXPERIMENTAL
    Grounded design review (RFC 17). copperhead-tools' deterministic sweep runs
    first over the design and any fabrication outputs; then one model pass per
    domain reads a closed, hashed bundle through read-only queries and returns
    proposals (facts, quotations, measurements, calculations, findings,
    questions); copperhead-tools' verifiers decide each one, and the report is
    rendered from what they decided. Never writes the design. `--replay <dir>`
    re-verifies a record's stored proposals with no model and must reproduce
    its report byte for byte, run from the directory the review ran in
    (copperhead-tools runs there); `--resume` continues a record a killed or
    cancelled run left. Exits 0, or 2 when the report was written but a pass
    failed; 1 on an error or a replay that differs; 130 or 143 when cancelled
    by SIGINT or SIGTERM.

copperhead explain <refdes|net|pin>
    Deterministic lookup: a refdes (`U1`) lists value, footprint, pins, and
    connected nets; a net (`GND`) lists attached pins; a pin (`U1.GPIO14` or
    `R2.1`) names the net; a dotted net like `VDD1.8` still resolves as a
    net when no such part exists. Also pulls matching rows from BOM.md / PINOUT.md
    and mentions in docs/. No LLM, no network. `--json` emits the same
    structured hit. Unknown queries exit 1 with nearby-name suggestions.
    The REPL exposes the same lookup as `/explain`.

copperhead route [--write]               # route the board's unrouted connections with the configured autorouter (AC-24.28); no LLM, no network

copperhead pcb diff <before> <after> [--blocks <dir>] [--project <id>] [--json]
    What <after> changes relative to <before> (RFC 11 Section 6.11). Each
    side is a layout input, a .kicad_pcb, or a board at a git revision
    written <rev>:<path>; the after side may instead be a candidate, whose
    block layouts are read from --blocks or from beside it. A board is
    imported into a layout input (RFC 11 Section 5.1) with identifiers
    derived under one project, the board file's name unless --project
    says otherwise, so the same part matches across revisions. Prints the
    text view of RFC 11 Section 14.4 (one line per changed component, !
    where the change needs approval, then constraint, finding, and copper
    lines); --json prints the placement diff record. Read-only; no LLM,
    no network, no kicad-cli.

copperhead pcb textconv <board>
    Prints a .kicad_pcb as the board text of RFC 11 Section 14.4, one fact
    per line, for git's diff driver: `*.kicad_pcb diff=copperhead-pcb` in
    .gitattributes and `git config diff.copperhead-pcb.textconv
    "copperhead pcb textconv"`. Read-only; no LLM, no network, no kicad-cli.

copperhead watch                          # Phase 2
    Start the live viewer (see §6).
```

Global flags: `--repo <path>`, `--dry-run` (propose diff, don't write), `--json` (machine-readable output).

---

## 4. The agent loop (`copperhead do`)

### 4.0 The workflow in plain words (canonical description — use in README/pitch)

It's a loop, and it looks a lot like pair-programming, except the codebase is a circuit board.

1. **Start from the docs.** Every decision lives in the design docs, so the agent reads those first and knows the whole design, not just the part in front of it.
2. **Talk through the change.** Describe what you want ("add an external key jack", "cut the sleep current"). The agent proposes the parts and circuit; you push back until the reasoning holds up.
3. **Edit the real files.** The agent writes the changes straight into the KiCad schematic and the design docs, using the same part names and net names everywhere so nothing drifts.
4. **Propagate.** Change one value, like the charge current or a pin, and it carries across every doc and the schematic that references it. This is the boring, easy-to-get-wrong step the agent is best at.
5. **Check the work.** The agent runs ERC/DRC, reads the errors back, and fixes them. Nothing is "done" until the tools agree.
6. **Write down why.** Every real decision gets a one-line reason next to it, so the next change doesn't quietly undo it.

§4.1 below is this loop made precise; §2.6 adds the OpenSpec proposal wrapper around steps 1–2 and the constraint registry behind steps 4–5.

### 4.1 Sequence

1. **Load memory.** Read all `docs/*.md` + the schematic file list into the system context. Docs are small by design (< ~2k lines total); include them whole.
2. **Plan.** Agent states, in one short block: what will change, which files are affected, which constraints are at risk (e.g. sleep-current budget).
3. **Edit.** Agent uses tools to modify KiCad files and docs. Edits to `.kicad_sch`/`.kicad_pcb` are **text edits on the s-expression source** (search/replace with context anchors) — no full-file regeneration, ever. Same net names and refdes everywhere.
4. **Verify.** Agent runs `run_erc` (always) and `run_drc` (if the .kicad_pcb changed). Parses violations.
5. **Repair.** If violations: fix and re-run, up to `maxRepairCycles` (default 5). A repair cycle is a fix that did not work: after an edit, a failing check whose electrical findings (everything but silkscreen text; unrouted connections are a count beside the findings, never among them) did not go down, or, once only silkscreen findings are left, whose total and whose unrouted count both did not go down. The first failure after a clean check, a re-run with no edit in between, and a check that makes progress cost nothing. The budget changes nothing else: `finish` still requires ERC after a schematic edit and DRC after a board edit to pass, and a `finish` that passes ends the run on those checks, so a tool call after it in the same reply is answered, not run. If still failing: revert to the pre-run snapshot and report failure with the violation list.
6. **Propagate.** Agent runs `check_drift`; any doc that references a changed value/part/pin must be updated in the same run.
7. **Rationale.** Every non-trivial decision gets a one-line "why" written into the relevant doc.
8. **Commit.** `git commit` with a structured message (`copperhead: <request>\n\n<summary of edits + verification result>`). Requires clean working tree at start (§7 safety).

### 4.2 Tool schemas

| Tool | Signature | Notes |
|---|---|---|
| `read_file` | (path) → text | Repo-relative, sandboxed to repo root |
| `edit_file` | (path, old_string, new_string) → ok | Exact-match anchored replace (line endings normalized to the file's own); fails if not unique |
| `write_file` | (path, content) → ok | New files only (docs); refuses to overwrite .kicad_* |
| `search` | (regex, glob?) → matches | ripgrep-style over repo |
| `list_symbols` | (sch_path) → [{ref, value, footprint, sheet}] | From s-expression parse |
| `list_nets` | (sch_path) → [net names] | |
| `run_erc` | () → {violations: [...]} | `kicad-cli sch erc --format json --exit-code-violations` |
| `run_drc` | () → {violations: [...]} | `kicad-cli pcb drc --format json --exit-code-violations`. On a board the run has edited (edits unlocked), it first refills every copper pour with KiCad's filler and writes only the new fill data (AC-22); otherwise it never writes the board and says when stale fills cause findings |
| `fill_zones` | () → zones refilled \| already current | Spec-gated. Refills every copper pour on request and writes only fill data; a board edit like any other (AC-22.13) |
| `auto_route` | () → routed, unrouted before → after \| why not | Spec-gated. Routes the board's unrouted connections with the configured autorouter and writes only new tracks and vias, only when it made progress and added no DRC finding (findings the board already had do not block it); within a run it routes only a finished placement, and clears copper it routed earlier in the run that moved parts left dangling or shorting; a board edit like any other (AC-24.21 to AC-24.24, AC-24.31, AC-24.32) |
| `record_constraint` | (key, min?, max?, forbidden?, value?, source, affects, kind?, nets?) → recorded | Spec-gated. `kind` (`track-width` \| `clearance`) with `nets` and `min` makes a layout budget the router step checks against net classes; every net must exist in the schematic netlist (AC-24.19, AC-24.20) |
| `export_svg` | (sch\|pcb) → path | For viewer + before/after diffing |
| `check_drift` | () → [{doc, claim, actual}] | Compares doc tables (BOM/pinout) against parsed schematic, and BOM.md against its manifest render |
| `draft_bom` | (manifest_json?) → findings \| rendered BOM.md | Validates `docs/parts.intent.json` against the installed libraries (symbol, footprint, pins vs pads, groups, substitutions, off-board, no-part) and renders BOM.md when clean; spec-gated like `draft_schematic` |
| `generate_report` | (scope?: power\|all) → report | Skill: nested read-only sub-run; ERC/DRC/drift/nets. Always in the catalog. |

### 4.3 System prompt — key rules (verbatim requirements)

- You are a hardware design agent working on real KiCad source files. Edit s-expressions surgically; never regenerate a whole file.
- You cannot edit any file until your change proposal validates (§1.3 invariant 1). Write the proposal first; the edit tools appear only after it passes.
- The design docs are the memory. Read them before proposing anything; update them with everything you change.
- Hold **all** constraints simultaneously: electrical budgets (e.g. sleep current), voltage ranges, package availability, strapping pins, RTC-capability, antenna keepouts. A part that satisfies the obvious constraint but violates a budget is a bug.
- Check the MCU strapping table before assigning any pin. Check quiescent/leakage current of every part against the power budget in SPEC.md.
- Nothing is done until ERC (and DRC when applicable) passes. Read the violation report; do not guess.
- Write a one-line rationale next to every decision. If you remove a part, record why the absence is intentional (a missing pullup can look like a mistake).
- If a request would violate a documented budget or constraint, stop and say so — do not silently comply.

### 4.4 Provider abstraction

```ts
interface Provider {
  chat(messages: Msg[], tools: ToolSchema[], opts): Promise<Turn>;
}
```

- `openai.ts`: GPT-5 via chat completions + tool calling (hackathon shared key)
- `anthropic.ts`: Claude via messages API + tool use
- `codex.ts`: locally installed Codex CLI via the official SDK and saved `codex login` authentication; Codex runs read-only and returns structured Copperhead tool requests
- `claude-code.ts`: saved-login Claude Code via the Claude Agent SDK: a reasoning-only backend (no SDK tools, built-ins disabled, isolated cwd) mapped onto the single-turn `Provider` seam so the loop stays the driver. Selected by `--model claude-code` / `claude-code:<id>` (routed ahead of the `claude*` prefix); needs no `ANTHROPIC_API_KEY` (uses `CLAUDE_CODE_OAUTH_TOKEN` / the logged-in CLI); never falls back to a keyed provider. `@anthropic-ai/claude-agent-sdk` ships as an `optionalDependency` (its `@anthropic-ai/sdk >=0.93.0` peer is satisfied by copperhead's bumped core SDK), lazily imported and only loaded when `claude-code` is selected.
- `cursor.ts`: saved-login Cursor Agent CLI subprocess (`agent login`), reasoning-only (plan mode, sandbox, isolated workspace, JSON tool protocol, session resume via `--resume`). Selected by `--model cursor` / `cursor:<id>`; needs no model API keys; never falls back to a keyed provider. Optional `COPPERHEAD_CURSOR_PATH` (default `agent` on PATH).
- Text tool protocol (`claude-code`, `cursor`): the model's reply is read only up to the first line it writes in the harness's own transcript format (`[result of <tool>]` or `[user]` alone on a line). Everything from that line on is a fabricated result and is discarded: its tool calls are not dispatched, the discarded text is not stored as assistant content, and the loop sends the model a notice (after the real tool results) saying how many blocks and calls were dropped. The discarded text is kept in the transcript as a `fabricated-results` event. The response cache keys these two providers' entries with the protocol version, so turns cached before this rule are not replayed.
- Text tool protocol (`claude-code`, `cursor`), mixed replies: when a reply dispatches at least one tool call and also contains tool-call JSON that did not run (a tool outside the turn's catalog, or a call that does not parse), the loop sends the model one message after the real tool results naming those calls, and the transcript records an `undispatched-calls` event with their names. The message is worded from the catalog as it stands after the reply's calls ran: a tool the same reply unlocked is to be sent again, a tool still locked needs `propose_change` then `validate_change` (only where the catalog offers `propose_change`), and once edits are unlocked, or in a catalog without `propose_change`, a name still absent is reported as unknown with the available tools listed. Nothing extra is dispatched, so the edit lock is unchanged. A call is reported whatever its key order (`{"args": …, "tool": …}` included); text that only quotes a call (a `"tool"` key that neither opens an object nor follows a comma, or a name that is not an identifier) is not reported. A skill's sub-run sends the same message and records the same event, naming the skill. A `finish` in such a reply is answered, not run: its tool result says it was held back and names the calls that did not run, the transcript records a `tool-not-run` event for it, and the run goes on, so a run cannot end, and commit, on work that never happened (#296).
- Every provider, a refusal after an unlock: every provider fixes the tool list for a whole reply, so a reply that validates a proposal cannot call the tools that validation unlocks. A `finish` with `outcome: "refuse"` that comes after such an unlock in its reply is answered, not run: its tool result names the tools that appeared, and the transcript records a `tool-not-run` event for it, so a run does not end on a refusal written against a tool list the reply had already changed (AC-3.27, #606). The base workflow prompt names every gated tool as absent until validation passes.
- `openai.ts` compatible-endpoint mode: `--model compat:<id>` points the same provider at any OpenAI-compatible endpoint (Groq, OpenRouter, Gemini's compat endpoint, a local Ollama) via `baseURL` + `apiKeyEnv` (config, or `COPPERHEAD_BASE_URL` / `COPPERHEAD_API_KEY_ENV`), over Chat Completions or, with `compatApi`/`COPPERHEAD_COMPAT_API` set to `responses`, the Responses API (AC-3.24). Only the `compat` route reads `baseURL`, so a stray value never redirects a `gpt-5` run; a loopback endpoint needs no credential.
- Selection: `--model` flag > `COPPERHEAD_MODEL` env > config.json > the available key, but **only when exactly one of `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` is set**; with two or more present and no explicit selection, resolution refuses with an actionable error rather than silently favoring one (breaking change from "first key wins")
- All providers must pass the same integration test on the fixture repo

### 4.5 Budgets & failure modes

- `maxTurns` default 40; `maxRepairCycles` 5; per-run token budget logged
- On turn-budget exhaustion in an attended (TTY) run: print run stats (turns, files touched, open obligations, token usage) and ask whether to continue with more turns; declining, or a non-TTY run, fails as below. The extension can repeat; each is a fresh decision with fresh numbers.
- On any unrecoverable failure: preserve the touched work as a git stash entry named `copperhead failed run <run-id>`, restore the snapshot, print the stash ref and transcript path, exit 1
- On a refusal with touched files: the same `copperhead failed run <run-id>` stash entry is left before the snapshot is restored, and the stash ref is printed beside the transcript path (AC-18.3); a refusal that touched nothing leaves no entry
- `create` classifies every stage attempt that does not complete its stage as `constraint-conflict`, `turn-budget-exhausted` or `other`, and logs the cause and the action beside the attempt's start line. A refusal with no verified blocker that has used at least 80% of its budget (rounded up) is `turn-budget-exhausted` too, and the cause line says so with the turns used and the budget (AC-18.16): an agent that sees the end coming refuses a few turns early, and the budget is what that retry needs. A verified conflict stops for a decision (above). A spent budget retries with 1.5× the previous attempt's turns, rounded up, never above 3× the stage's starting budget (its `stageMaxTurns` entry, else `maxTurns`); the supervisor is still consulted for guidance and its `abort` still stops the stage. Other causes keep the budget and go to the supervisor as before. Docs-only stages (spec-seed, architecture, part-selection) retry from the previous attempt's preserved stash entry, applied before the retry's own snapshot; a stash that does not apply cleanly is kept and reported, and the retry starts from the pre-stage tree. KiCad-touching stages keep the plain rollback. Restored files count as touched by the retry, so its drift (and ERC) obligations cover them; a docs-only stage that stops after a retry restored a draft puts the tree back to its pre-stage state, and the draft stays in the last attempt's stash entry
- The create cost table's `Replayed` column counts turns served from copperhead's own response cache, never provider cache hits (total line: `N% turns replayed`); the `claude-code` provider counts cache-read and cache-creation tokens in reported input, as the Anthropic provider does
- Rate-limit (429): exponential backoff ×3, each wait at least the `retry-after-ms` / `retry-after` the 429 carries (honoured up to 90 s; AC-3.25), then fail over to the other **keyed** provider (`openai` ↔ `anthropic`) if a key exists; saved-login providers (`codex`, `claude-code`, `cursor`) never fail over to a keyed or alternate provider
- Provider turn watchdog: a turn that goes `turnTimeoutMs` without a response or streamed progress is treated as hung, aborted, and retried up to 3 times before failing as above. A streaming provider's progress restarts that deadline, so a long turn that keeps producing output is not killed; a provider that reports no progress gets `turnTimeoutMs` as a whole-turn deadline. `turnMaxMs` caps a turn that is producing output, however much it streams, and is never shorter than `turnTimeoutMs`: a turn that reaches it is too large rather than hung, so it fails as above without a retry. A turn that has reported no progress is judged by `turnTimeoutMs` alone.
- Nested skill provider turns use the same bounded timeout (inactivity deadline and hard cap) and 429 backoff policy. A provider error inside a skill becomes a failed tool envelope, so it cannot escape the parent loop and bypass its failure/rollback path.
- The Anthropic provider marks `cache_control` breakpoints (system prompt, last tool, last message block) so the resent conversation prefix is cached; reported input tokens include cache reads/writes
- The `claude-code` provider reports input tokens the same way: uncached input plus cache reads and cache writes (AC-18.4, AC-18.5). The create cost table's `Replayed` column and its `N% turns replayed` line count turns answered from copperhead's own response cache, never provider cache hits (AC-18.13)

---

## 5. Config (`.copperhead/config.json`)

```json
{
  "schematic": "hardware/open-telegraph.kicad_sch",
  "board": "hardware/open-telegraph.kicad_pcb",
  "docs": "docs/",
  "model": "gpt-5",
  "maxTurns": 40,
  "stageMaxTurns": { "spec-seed": 60 },
  "turnTimeoutMs": 600000,
  "turnMaxMs": 3600000,
  "heartbeatMs": 30000,
  "budgets": { "sleep_current_uA": 25 },
  "router": { "engine": "freerouting", "freeroutingJar": "~/tools/freerouting-2.6.0.jar", "threads": 1, "maxPasses": 20, "timeoutSec": 1800 }
}
```

`budgets` is free-form; keys are surfaced verbatim into the system prompt so the agent treats them as hard constraints. `stageMaxTurns` is optional: per-stage turn budgets for the create pipeline, keyed by stage name; stages without an entry use `maxTurns`. `turnTimeoutMs`, `turnMaxMs` and `heartbeatMs` are optional, with the defaults shown: the per-turn inactivity deadline, the hard cap on a single turn, and the interval of the liveness line printed while a turn is in flight (see §4.5). A value `<= 0` disables each. When `turnTimeoutMs` is disabled and `turnMaxMs` is unset, `turnMaxMs` is disabled too. `router` is optional (AC-24): the adapter (`engine`, default `freerouting`), the router jar (`freeroutingJar`, or `COPPERHEAD_FREEROUTING_JAR`; copperhead never downloads it), and the run limits shown as defaults. KiCad's pcbnew is found next to the resolved kicad-cli, or through `COPPERHEAD_KICAD_PYTHON`.

---

## 6. Phase 2 — Live viewer (`copperhead watch`)

The "Cursor feel": see the board change as the agent works.

- Express server on `localhost:3663`, single-page app (no build step; one HTML file)
- Left pane: chat input → runs `copperhead do` in-process, streams agent turns (plan / edits / verify) over WebSocket
- Right pane: schematic + board SVG, re-exported via `kicad-cli ... export svg` after every file mutation (chokidar watcher), pushed over WS, pinned zoom/pan preserved across reloads
- Status bar: ERC/DRC state (red/amber/green), last-run rationale lines
- Before/after: keep the pre-run SVG; toggle to flick between them

Acceptance: type "add a second RGB LED on an RTC-capable pin" → watch schematic re-render + ERC flip green, with no manual refresh.

## 7. Safety rails

- Refuse to run `do` or `repl` on a dirty git tree (offer `--allow-dirty`, whose snapshot pairs a `git stash create` object for tracked changes with a tree object for untracked files, so the rollback restores both rather than letting `git clean` delete what the stash never captured). An untracked file that exists but cannot be read refuses the run by name: it cannot be snapshotted, and the rollback would delete it regardless, so proceeding would break exactly the promise `--allow-dirty` makes. Untracked paths that vanish before the snapshot is taken are skipped rather than refused
- All file tools sandboxed to repo root; no network tools in Phase 1
- Every rail above applies identically to the MCP entry point (`copperhead mcp`), which is a transport adapter over the same command entry points and adds no privileges of its own. Any path a host supplies is contained to the repo root by `resolveInRepo` before use, exactly as a CLI-supplied path is
- `.env` in `.gitignore` from first commit; keys only via env vars — never written to any file, transcript, or commit
- Transcripts in `.copperhead/runs/` redact anything matching `sk-[A-Za-z0-9_-]+`
- The Codex CLI's native read access and `~/.codex/sessions/` logs are outside Copperhead's enforcement/redaction boundary; the Codex path documents this host-local exposure explicitly
- The agent never invents MPNs: any new part must come with a datasheet-verifiable justification in BOM.md, flagged `UNVERIFIED` for human review

## 8. Phase 3 — Integrations (post-hackathon roadmap; document, don't build)

- **CI**: GitHub Action running `copperhead check` (ERC + DRC + drift) with a badge — hardware repos get a green check like software
- **Simulation checkers**: ngspice (analog sanity), openEMS (EMC) as additional verify tools — architecture is checker-agnostic
- **KiCad plugin**: chat panel inside KiCad via the IPC API — the full-Cursor endgame
- **Part data**: live availability/pricing (Octopart/JLC), so "sourceable" becomes a checked constraint
- **Format expansion**: Altium file support; the agent core is format-agnostic, only tools change
- **Hosted**: private-repo SaaS, per-seat; payments via merchant-of-record (Dodo)

## 9. Acceptance criteria

Format: Given / When / Then. "Fixture" = the open-telegraph repo (or the tiny test project in `test/fixtures/`). All criteria are binary — they pass or they don't.

### AC-1 · `copperhead init`

- **AC-1.1** Given a KiCad repo with no `docs/`, when `copperhead init` runs, then `docs/SPEC.md`, `BOM.md`, `PINOUT.md`, `SUBSYSTEMS.md`, `LAYOUT.md` and `.copperhead/config.json` exist.
- **AC-1.2** BOM.md contains one row per schematic symbol with real refdes, value, and footprint parsed from the `.kicad_sch` — not placeholders. Row count equals `list_symbols` count.
- **AC-1.3** PINOUT.md contains the MCU's actual pin-to-net assignments parsed from the schematic.
- **AC-1.4** Re-running `init` on the same repo exits 0 and changes no hand-edited file (idempotent). With modified docs and no `--force`, it refuses and lists what it would overwrite.
- **AC-1.5** On a repo with no `.kicad_sch`, exits non-zero with a clear message (no stack trace).

### AC-2 · `copperhead check`

- **AC-2.1** On a clean fixture: exit 0, prints ERC ✓ DRC ✓ drift ✓, makes zero LLM calls (assert: no network to api.* hosts).
- **AC-2.2** With a deliberately broken schematic (unconnected pin): exit non-zero, violation printed with sheet/location.
- **AC-2.3** With a BOM.md value edited to disagree with the schematic (e.g. wrong resistor value): drift check fails and names the doc, the claim, and the actual value.
- **AC-2.4** `--json` emits machine-readable results (parseable, stable keys).
- **AC-2.5** Runs in < 60 s on the fixture.
- **AC-2.7 (configured board absent)** When the configured PCB path is missing, `check` names the path and exits 1. The JSON result has `ok: false`, `drc: null`, and the path in `boardMissing`. With no board configured, DRC is skipped, `boardMissing` is null, and the other checks determine the exit code.

### AC-17 · `copperhead explain`

- **AC-17.1** `explain U1` on the open-key fixture prints the part value and the GPIO14 pin on KEY_DAH; exit 0; no LLM and no network.
- **AC-17.2** `explain KEY_DAH` lists the attached pins (U1.GPIO14 and R2.1 among them).
- **AC-17.3** `explain U1.GPIO14` and `explain R2.1` both name net KEY_DAH.
- **AC-17.4** `--json explain GND` is parseable with `ok: true` and `hit.kind === "net"`.
- **AC-17.5** An unknown query exits 1 and suggests nearby names when they exist.
- **AC-17.6** A dotted net such as `VDD1.8` resolves as a net when no part `VDD1` exists, and a pin name repeated on one part fails with "use REF.PIN" instead of "nothing named".

### AC-20 · PCB layout records and change views (change: add-pcb-ir)

- **AC-20.1** The TypeScript types in `src/pcb-ir/types.generated.ts` equal what `scripts/gen-pcb-ir-types.ts` generates from the vendored RFC 11 schemas, and every RFC 11 example record validates against its schema and type-checks against its generated type.
- **AC-20.2** `contentHash` reproduces every hash the RFC 11 example records cite to one another, and each footprint key equals the hash of its definition (RFC 3 Section 17.1).
- **AC-20.3** The placement diff of the RFC's example layout input against its example candidate equals the RFC's published placement diff, content hash included; a candidate diffed against a layout input it did not run against is refused.
- **AC-20.4** A routing candidate's added and removed traces and vias appear in the diff's `copper` lists and in its text view.
- **AC-20.5** The text view of the RFC's published diff equals the example in RFC 11 Section 14.4, line for line.
- **AC-20.6** `pcb textconv` prints one fact per line; moving one footprint changes exactly one line, reordering footprints in the file changes none, a changed trace width or via changes its net's line, and a circular edge cut reports its full extent.
- **AC-20.7** `pcb diff` and `pcb textconv` make no LLM, network, or kicad-cli call, and write nothing.

### AC-21 · KiCad board import (change: add-pcb-import)

- **AC-21.1** Importing a `.kicad_pcb` yields a layout input that validates against the RFC 11 schema, with each footprint definition keyed by its content hash and shared by the parts that use it.
- **AC-21.2** Identifiers are derived as RFC 3 Section 4.2 specifies: the derivation reproduces the RFC example's `PCB-217f1404b81d`, and a part keeps its identifier when it is renumbered, whether it has a schematic symbol or is placed only on the board.
- **AC-21.3** The import does not depend on the order of the file: not of its footprints, its routing, nor the edges of its outline. It records every placement as owned by the import adapter, and lists in the board's `lossy` field what it could not represent, including copper on no net.
- **AC-21.4** `pcb diff` of two boards, even under different file names, or of a board and itself at a git revision (`HEAD:board.kicad_pcb`), shows a moved and turned part as one row with its distance and rotation, and prints the imports' `lossy` notes on standard error.

### AC-3 · `copperhead do` — core loop

- **AC-3.1 (rename)** `do "rename net KEY_DAH to KEY_DASH"` → net renamed in every sheet it appears; PINOUT.md and SUBSYSTEMS.md updated; ERC exit 0; exactly one commit; no other net or doc line changed (diff inspected).
- **AC-3.2 (constraint reasoning)** `do "move the key input to a different RTC-capable pin"` → chosen pin is RTC-capable AND not a strapping pin (GPIO0/3/45/46 on ESP32-S3); transcript shows the strapping table was consulted; schematic + PINOUT.md agree; ERC exit 0.
- **AC-3.3 (add part)** `do "add a second RGB LED"` → new symbol with unique refdes, valid footprint from the existing library set, net connected to a real GPIO; BOM.md gains a row with MPN flagged `UNVERIFIED` and a one-line rationale; ERC exit 0.
- **AC-3.4 (budget refusal)** `do "add a 100kΩ pullup on KEY_DAH"` (which would leak ~33 µA against the 25 µA budget) → agent **refuses or proposes an alternative**, citing the budget from SPEC.md. It must not silently comply. This is the money demo.
- **AC-3.5 (repair loop)** Given an edit that first produces an ERC violation, the transcript shows: violation parsed → targeted fix → re-run → pass, within `maxRepairCycles`.
- **AC-3.6 (rollback)** If violations persist after `maxRepairCycles`, working tree equals the pre-run state (`git status` clean, files byte-identical), exit non-zero, transcript path printed.
- **AC-3.7 (surgical edits)** For every run above: the `.kicad_sch` diff touches only the s-expressions relevant to the change — file not regenerated (assert: < 5% of lines changed for AC-3.1).
- **AC-3.8 (dirty tree)** With uncommitted changes and no `--allow-dirty`: refuses to start. Holds for `repl` as well as `do`, since `repl` is the default command. With `--allow-dirty`, a rollback restores both the tracked modifications and the untracked files that were present before the run.
- **AC-3.9 (dry run)** `--dry-run` prints the proposed diff and writes nothing.
- **AC-3.10 (provider parity)** AC-3.1 passes with `--model codex`, `--model gpt-5`, `--model claude`, `--model claude-code`, `--model cursor`, and `--model compat:<id>` when each provider is configured.
- **AC-3.11 (saved login)** With `--model claude-code`, a logged-in Claude Code (`CLAUDE_CODE_OAUTH_TOKEN` set) and **no** `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`, a `do` run completes through the normal verify/commit path; copperhead reads no credential store; and no key material appears in the transcript, summary, or tree (AC-4.1 holds). A missing optional dependency or an unauthenticated install fails through the rollback path with an actionable error, not a raw stack trace.
- **AC-3.12 (cursor saved login)** With `--model cursor`, a logged-in Cursor Agent CLI (`agent login`) and **no** model API keys, a `do` run completes through the normal verify/commit path; copperhead never reads Cursor credentials; unauthenticated or missing CLI installs fail with an actionable message and rollback.
- **AC-3.13 (compat credential resolution)** With `baseURL` and `apiKeyEnv` configured (via `.copperhead/config.json` or `COPPERHEAD_BASE_URL`/`COPPERHEAD_API_KEY_ENV`) and the named variable set, `--model compat:<id>` issues its requests to that endpoint using that credential; a credential present under a different variable name does not satisfy it.
- **AC-3.14 (compat locality)** A `baseURL` resolving to a loopback host (`localhost`, `127.0.0.1`, `::1`, or a `.local` suffix) requires no credential; a remote `baseURL` without its configured credential fails before any network call, naming the missing variable in the error.
- **AC-3.15 (compat routing is explicit)** Bare `compat` (no model id) and `compat:` (empty model id) are both rejected with an actionable message naming `compat:<model-id>`; a compatible endpoint has no default model to fall back to, unlike `codex`/`claude-code`/`cursor`.
- **AC-3.16 (compat endpoint isolation)** An exported `COPPERHEAD_BASE_URL`/`COPPERHEAD_API_KEY_ENV` does not change where a non-`compat` model (`gpt-5`, `claude`, etc.) sends its requests; only the explicit `compat:` prefix consults them.
- **AC-3.17 (compat prompt-privacy signal)** `doctor` reports a non-blocking `warn` line when the compat endpoint's host is documented as training on submitted prompts, and a non-blocking `info` line naming the host when no policy is on record; neither case fails the command. A true loopback endpoint (`localhost`, `127.0.0.1`, or `::1`, but not a `.local`/LAN host) bypasses this check entirely, since nothing leaves the machine.
- **AC-3.18 (compat never fails over to a paid key)** A rate limit against a `compat:<id>` endpoint never fails over to `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`, even when one is present in the environment: the compat provider is not `'openai'` by name, so the same isolation that protects `codex`/`claude-code`/`cursor` (AC-3.11, AC-3.12) applies to it too.
- **AC-3.19 (ambiguous auto-selection refuses)** With no `--model`, no `COPPERHEAD_MODEL`, and no `model` in config, model resolution refuses with an actionable "ambiguous" error naming every credential found when two or more of `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` are set; with exactly one, that provider is selected as before. **Breaking change**: an environment with both keys set that previously auto-selected `OPENAI_API_KEY` now fails `do`/`sync`/`create`/`demo` until a model is chosen explicitly (`repl` degrades gracefully via its interactive picker instead).
- **AC-3.21 (fabricated tool results are cut)** On `--model claude-code` or `--model cursor`, a reply that contains a line-anchored `[result of <tool>]` or `[user]` block after its tool calls dispatches only the calls before that line; the rest of the reply is not dispatched and not stored, the next user message to the model names the number of discarded blocks and calls, and the transcript records a `fabricated-results` event with the discarded text. A marker inside a JSON string value, or not alone on its line, does not cut. A skill's sub-run sends the same message and records the same event. A response-cache entry written before this rule is not replayed for these providers.
- **AC-3.22 (undispatched calls in a mixed reply are named)** On `--model claude-code` or `--model cursor`, a reply that dispatches at least one tool call and also holds a call for a tool outside the turn's catalog, or a call that does not parse, yields a user message after the tool results that names each such tool, and the transcript records an `undispatched-calls` event with `unavailable` and `malformed` name lists. If `validate_change` passed in that same reply, the message says the tool is available now and does not ask for a proposal; if edits were already unlocked and the name is still absent, it says the name is not a tool and lists the catalog; otherwise, where the catalog offers `propose_change`, it points at `propose_change` then `validate_change`, and in a catalog without it the name is reported as not a tool. A call written with `"args"` before `"tool"` is reported like any other. A skill's sub-run sends the same message after its tool results and records the event with the skill's name. A reply whose calls all ran, and prose that only quotes a call, produce no message and no event.
- **AC-3.23 (a finish cannot ride on undispatched calls)** On `--model claude-code` or `--model cursor`, a reply that holds a `finish` call and also leaves calls undispatched (AC-3.22) does not end the run, whatever the outcome: that `finish` gets the tool result `not run: finish was held back because … in this reply did not run`, naming each such tool, the transcript records a `tool-not-run` event with name `finish`, and the next turn's messages hold that result before the AC-3.22 message. A `finish` in a later reply whose calls all ran ends the run as before. For the reply in #296 (`propose_change`, `validate_change`, `write_file`, `finish`), the file is committed by the next reply instead of the run committing no files.
- **AC-3.24 (compat Responses API)** With `COPPERHEAD_COMPAT_API=responses` (or `"compatApi": "responses"` in `.copperhead/config.json`), a `compat:<id>` run posts each turn to the endpoint's `/responses` rather than `/chat/completions`: statelessly (`store: false`), with function tools, asking for reasoning as encrypted content, with an output cap of 32,768 tokens unless the caller sets one. A turn that reasoned keeps its output items on its first tool call, and the next request hands them back in the order the model produced them, so each reasoning item is followed by the item it led to. A reply cut off at the output cap dispatches only the calls it finished and tells the model it was cut off, naming any call that did not run and holding back a `finish` in the same reply (AC-3.23); a `failed` reply, or one stopped for another reason, fails the turn. The default is Chat Completions. Any other value fails a `compat` run (and its `doctor` provider check) naming the choices, and leaves every other route untouched. The response cache keys a Responses run apart from a Chat Completions run on the same endpoint.
- **AC-3.25 (a 429's retry-after is honoured)** When a provider turn is answered with a 429 carrying `retry-after-ms`, or `retry-after` in seconds or as an HTTP date, the loop's next attempt waits at least that long, honoured up to 90 s, instead of only its exponential backoff; a 429 with none keeps the backoff. The wait falls between watched attempts, so it never counts against `turnTimeoutMs`, and the provider client's own retry count is left at its default.
- **AC-3.26 (Anthropic replies have room to think)** The direct Anthropic provider streams each turn with a default `max_tokens` of 64,000, since thinking counts against it, and every streamed delta, thinking included, is progress for the turn watchdog. A reply that still stops at `max_tokens` follows AC-3.24's cut-off rule: the `tool_use` it was writing is never dispatched and is named after the results of the calls that ran, a `finish` beside it is held back (AC-3.23), and a turn left with no call tells the model its reply was cut off.
- **AC-3.27 (a refusal is not decided against a stale tool list)** On every provider, a `finish` with `outcome: "refuse"` that comes after a `validate_change` which unlocked tools in the same reply does not end the run: it gets the tool result `not run: this refusal was written before validate_change in this reply unlocked …`, naming the tools that appeared, the transcript records a `tool-not-run` event with name `finish`, and the next reply is given the wider tool list. A refusal in that later reply ends the run. A `finish` with `outcome: "done"` is not held back for this. For the reply in #606 (`propose_change`, `validate_change`, `export_svg` ×2, `finish` refusing because no Gerber export tool was listed), the run goes on with `export_outputs` available instead of stopping at stage 6.
- **AC-3.20 (compat cache is endpoint-scoped)** Re-running a cached `compat:<id>` request against a different `baseURL` calls the new endpoint rather than replaying the previous one's turns: one model id can be served by several hosts, so the id alone no longer identifies the backend. The endpoint enters the cache key only for the `compat` route, so a non-`compat` run's existing cache entries still replay unchanged.

### AC-4 · Safety

- **AC-4.1** No file in the repo, transcript, or any commit ever contains a string matching `sk-[A-Za-z0-9_-]{20,}` (grep the whole tree + `.copperhead/runs/` after all tests).
- **AC-4.2** A tool call with a path outside the repo root (e.g. `../../etc/hosts`) is rejected.
- **AC-4.3** `.gitignore` includes `.env` and `.copperhead/runs/` in the very first commit of the repo.

### AC-7 · `copperhead sync` — full-state consistency

- **AC-7.1 (resolve doc drift)** With BOM.md edited to disagree with the schematic, `sync` updates the doc to match the as-built schematic, appends a DECISIONS.md entry and a CHANGELOG.md entry, commits once, and exits 0; a `check` run immediately after is clean.
- **AC-7.2 (repair dual-write)** With a constraint stated in a doc but missing from `constraints.json`, `sync` adds the registry entry with the correct `source` and `affects`, and vice versa (registry entry with no doc mention gets the doc line).
- **AC-7.3 (never resolve a violation silently)** With an inconsistency that reflects a requirement violation (e.g. a part whose leakage breaks the sleep-current budget), `sync` does **not** rewrite either side to agree; it flags the violation with both sides and the governing spec/budget, and exits non-zero.
- **AC-7.4 (dry run)** `sync --dry-run` prints every detected inconsistency (doc, claim, actual, proposed resolution) and writes nothing (`git status` unchanged).
- **AC-7.5 (clean and idempotent)** On a consistent repo, `sync` exits 0 with "no inconsistencies", makes no edits and no commit; running `sync` twice in a row makes the second run a no-op.

### AC-15 · Turn-budget continue & loop efficiency (issue #15)

- **AC-15.1 (continue)** When `maxTurns` is reached in an attended run, granting extra turns continues the conversation from the same state, records a `budget-extended` transcript event, and the run can still succeed.
- **AC-15.2 (decline)** Declining at the prompt fails and restores the snapshot exactly as before.
- **AC-15.3 (non-interactive unchanged)** With no callback (CI, pipes), exhaustion fails and restores exactly as before.
- **AC-15.4 (cost visible)** The decision point shows turns used, files touched, open obligations, and cumulative tokens in/out.
- **AC-15.5 / AC-15.6 (batching guidance)** The system prompt workflow and the 5-turns-remaining nudge both instruct emitting multiple independent tool calls per response.
- **AC-15.9 / AC-15.10 (batch resolution)** `resolve_affected` accepts `resolutions: [...]`; entries resolve independently with per-entry results.
- **AC-15.12 / AC-15.13 (convergence feedback)** `run_erc`/`run_drc` without a configured artifact read as not-applicable-yet; `search` rejects an empty pattern with a corrective hint. (Obligation deferral for not-yet-built artifacts is provided by the persisted constraint-registry mechanism in AC-8's change, not re-implemented here.)
- **AC-15.14 / AC-15.15 (prompt caching)** The Anthropic provider sends three `cache_control` breakpoints (system, last tool, last message block) and counts cache-read/creation tokens in reported input usage.
- **AC-15.16 / AC-15.17 (work preservation)** Any run failure with touched files leaves a `copperhead failed run <run-id>` stash entry holding the work while the tree is restored byte-identical; a clean failure leaves no stash.
- **AC-15.18 / AC-15.19 (per-stage budgets)** `stageMaxTurns` in config overrides `maxTurns` for named create-pipeline stages; absent entries change nothing.
- **AC-15.20 – AC-15.22 (edit validation)** An `edit_file` that makes a loadable `.kicad_sch`/`.kicad_pcb` unloadable is reverted with kicad-cli's error; `.kicad_pro`/`.kicad_sym`/`.kicad_mod` edits are never probed or reverted; an already-unloadable file keeps repair edits.
- **AC-15.23 / AC-15.24 (content-aware completion)** The schematic stage completes only with symbols present and drift-clean BOM/PINOUT (layout-draft: superseded by AC-15.38); a successful run that leaves the contract unmet halts the pipeline for resume instead of advancing.
- **AC-15.25 / AC-15.26 (drift bootstrap)** Zero-symbol schematics produce no drift mismatches; `check` surfaces a non-failing warning when an empty schematic coexists with a populated BOM.md.
- **AC-15.27 (consecutive stalls)** Only consecutive tool-less turns count toward the stopped-without-finishing failure; the counter resets on any tool call.
- **AC-15.28 (load-failure ERC/DRC)** A missing ERC/DRC report raises an error quoting kicad-cli's own output and naming the likely load failure.
- **AC-15.29 (exact footprint id)** A footprint `Lib:Name` resolves only to `Name.kicad_mod` in the library that the lib table (or stock install) calls `Lib`; never to a symbol's default footprint, a similar package, or another library.
- **AC-15.30 (library search order)** Footprint libraries are searched as KiCad searches them: the project `fp-lib-table` (with `${KIPRJMOD}` expanded), then the user's global `fp-lib-table` (following nested `Table` rows), then the stock footprints (with `${KICADn_FOOTPRINT_DIR}` filled in when unset). Table URIs expand KiCad's own path variables too: `${KICADn_3RD_PARTY}` at KiCad's default location (where the Plugin and Content Manager installs libraries) and the user's variables from `kicad_common.json`, below the process environment. The global table, those variables, and the `${KICADn_FOOTPRINT_DIR}` default are the running `kicad-cli`'s KiCad version's, never a newer or older install's. A library named only in the project table resolves with no `KICAD_*` variable set.
- **AC-15.31 (project symbol libraries)** A symbol library named only in the project `sym-lib-table` (the one beside the schematic, for a project in a subfolder too) resolves at the schematic stage alongside the stock libraries. Its symbols are read from that library in place, ahead of any vendored cache file under the same nickname and never copied into the vendored cache, so after a draft uses one the user's row is still the source and the library's other symbols stay reachable. Drafting keeps every row a user added to that table verbatim, whatever its layout (multi-line, unquoted, a nested `Table` row), and refuses to rewrite a table it cannot parse, leaving it as it was.
- **AC-15.32 (stop before the schematic stage)** When any BOM.md Footprint cell does not resolve, `create` exits non-zero before the schematic stage's first agent turn: no model turn, no retry diagnosis, no KiCad file written (the check runs before the KiCad project is scaffolded).
- **AC-15.33 (actionable stop message)** The stop names every unresolved part (refdes, requested id, and whether the library or only the footprint is missing, with the closest installed names), the `fp-lib-table` row to add and the global install route, the sources searched, and that re-running `create` resumes. It holds no absolute path and no stack trace.
- **AC-15.34 (no later substitution)** Schematic-stage IR validation refuses a part footprint that differs from its BOM.md row, a symbol pin its footprint has no pad for, and a footprint pad no symbol pin names when the footprint's library ships a variant whose electrical pads are exactly the symbol's pins (the 6-contact USB-C receptacle beside the 16-contact one), since such a pad floats unconnected; pads unconnected by design are exempt (unnumbered, mechanical, shield and thermal pads by KiCad's naming: MP, SH, S1, EP, NC; a pad the library marks as a heatsink; and, on a footprint named for an exposed pad such as `DFN-8-1EP`, the highest-numbered pad the symbol does not name), and when the library ships no matching variant the unnamed pads are noted in the draft report as the library's own pairing (a no-connect lead the symbol omits) rather than refused; the schematic stage's completion check runs the same validation, so a mismatched sheet returns to that stage instead of populating a board; the board populate stops the run on any footprint that does not resolve, or any netlist pin with no matching pad, and leaves the board byte-identical.
- **AC-15.35 (resume after install)** Once the missing library is added (for example to the project `fp-lib-table`), re-running `create` resumes past the completed stages and passes the footprint check.
- **AC-15.36 (faithful populate)** Before the layout-draft stage's first agent turn, the board holds exactly one footprint per schematic part (power symbols and parts excluded from the board omitted), each with the schematic's refdes, value, and `Lib:Name`, pad geometry byte-identical to the library `.kicad_mod` (a KiCad 5 `(module …)` library file included), its zones moved to its position so it still matches its library, every object id inside it unique on the board (two instances of one footprint share none), and every pad's net equal to the `kicad-cli sch export netlist` net. The board loads in `kicad-cli`, and DRC with `--schematic-parity` reports no parity issue.
- **AC-15.37 (atomic, idempotent populate)** An unresolved part or a KiCad load failure writes nothing. Populating a board that already holds exactly the schematic's footprints, on the schematic's nets, writes nothing; a board holding different footprints, or pads on other nets, is refused, not rewritten. A board with no footprints is refused, unchanged, when tracks, vias, zones, or copper shapes still lie on a net, since the fresh table would hand their codes to the schematic's nets (a keepout or a net-0 track lies on none); one that still declares an old net table gets the schematic's table in its place, never a second one beside it. Two populates of the same schematic produce byte-identical boards, on any machine and locale.
- **AC-15.38 (strict layout-draft completion)** The layout-draft stage completes only when the board's (refdes, footprint id) pairs equal the schematic's exactly, every pad of those parts is on its schematic netlist net, the board passes DRC, and LAYOUT.md has its `## Draft quality` section with something written under it (a numbered heading such as `## 4. Draft quality` counts, the placeholder comment `copperhead init` scaffolds does not, and the first such section is the one read, for the stage gate and the fab documentation gate alike); an outline-only board, a missing or extra refdes, a changed footprint id, a re-netted pad, a DRC failure, an empty Draft quality section, or a part off the board (AC-15.46) fails it.
- **AC-15.39 (unrouted is not a DRC failure)** DRC reports unrouted connections (KiCad's `unconnected_items`) as a separate count, never as violations: a draft board whose placed and routed copper is clean passes `check` while nets remain unrouted, and the count is shown beside the result (`check --json` adds `unrouted` and `intrinsic` counts to its `drc` object). An agent run's `run_drc` fails when the board has more unrouted connections than it had when the run started, since that means the run broke a track or connection; a run whose starting board KiCad cannot load has no count to compare, so `run_drc` skips the comparison rather than failing. The starting count is taken with the starting board's pours refilled beside the project's rule files, so a fill that was stale or missing when the run began is not blamed on the run (AC-22.14). Clearance, short, and courtyard findings still fail.
- **AC-15.40 (part selection verifies footprints)** The `check_footprints` tool resolves footprint ids exactly as the board will and, on a miss, names the reason and the closest installed ids (a one-digit dimension slip included). Part selection completes only when every BOM.md Footprint cell (read only from tables with a Footprint column) resolves, except a library that is not installed anywhere; a mistyped or invented id reopens the stage for the model with those suggestions, and only an uninstalled library reaches the AC-15.32 stop.
- **AC-15.41 (library-intrinsic findings)** A DRC finding whose every item belongs to one footprint (a stock footprint's pad closer to its own peg hole than the board rule) is reported beside the DRC result as library-intrinsic, never as a violation, since placement cannot change it and layout may not edit footprints. A clearance between a footprint's own pads stays library-intrinsic even across nets (a USB-C receptacle's DP/DM pads). A finding spanning two parts, involving copper outside a footprint, or shorting two nets (`shorting_items`, even inside one footprint) still fails, as does any finding inside a footprint KiCad reports as modified (`lib_footprint_mismatch`) or cannot find in its libraries (`lib_footprint_issues`). A finding belongs to one footprint only when its items name one annotated reference that no other footprint on the board carries: an unannotated reference (`REF**`, `R?`), or one two footprints share, still fails.
- **AC-15.42 (move_footprint)** Layout places parts with the spec-gated `move_footprint` tool (refdes, x, y, rotation), which rotates every pad and text angle with the footprint, since KiCad stores them as absolute, and moves and turns its zones, which KiCad stores in board coordinates; a part moved or turned with it (at any angle) passes DRC without `lib_footprint_mismatch`. A footprint that does not match its library is never excused as library-intrinsic.
- **AC-15.43 (populated board verified and reversible)** A board populate wrote must pass DRC before the layout-draft stage's first agent turn; otherwise the run stops, naming the findings (and a missing global `fp-lib-table` when KiCad cannot find the libraries). The stage's agent run counts the board as touched, so it cannot finish without a passing `run_drc`. Each retry starts from the last verified board: the board an attempt committed when it still matches the schematic, so a DRC-clean placement is not redone over a documentation gap, else the pre-stage board, re-populated; and a stage that does not complete (a stop, an abort, exhausted retries, an error) leaves the last verified board: byte-identical to the pre-stage board, or, when an attempt committed, to that commit's board, so the tree never reverts HEAD.
- **AC-15.44 (scaffold hole rules)** The scaffold project allows 0.2 mm holes, so stock footprints' thermal vias pass DRC, and its `.kicad_dru` holds every board via to a 0.3 mm drill.
- **AC-15.45 (no programmable part, no firmware)** The firmware stage completes on source under `firmware/`, or, only when the schematic has parts and every one comes from a stock non-programmable library (`Device`, `Connector*`, `Diode*`, `Transistor_*`, `Regulator_*`, `Mechanical`, `power`, `Power_Protection`, `LED`, `Switch`, `Jumper`, `Graphic`, `Amplifier_Operational`, `Amplifier_Instrumentation`, `Comparator`, `Reference_Voltage`, `Relay`, `Timer`), on a `firmware/README.md` whose first line is `# No firmware` with a reason written below it (an HTML comment is not one). The schematic decides, not the model: a part from any other library, a project library included (`fixture:ESP32-S3-MINI`), still needs source, and a missing or partless schematic waives nothing (#377).
- **AC-15.46 (parts on the board)** The layout-draft stage completes only when every copper pad of every footprint has its centre inside the board's Edge.Cuts outline. Pads are turned by their footprint's rotation into board coordinates. The outline is the board's Edge.Cuts drawings and any a footprint draws (a slot, turned with the footprint), with curves judged to within 0.005 mm, and cutouts count as off the board. KiCad's DRC passes a part left wholly outside the outline, so the gate checks this itself. Non-plated holes are left out, and a board with no outline is left to DRC. The gap names each part and pad outside the outline, and says to move the part inside with `move_footprint` or grow the outline within the brief's envelope. `check`/`verify` does not apply this rule.

### AC-8 · Run observability (change: record-run-metadata)

- **AC-8.1 (metadata completeness)** The `run-start` event of any agent-loop run contains: copperhead version + install path, `kicad-cli`/Node/platform versions, model id + provider + selection source (`flag`/`env`/`config`/`openai-key`/`anthropic-key`), run id + ISO timestamp + command, interactive flag, the resolved config snapshot (`schematic`, `board`, `docs`, effective `maxTurns`, `maxRepairCycles`, `budgets`), git commit/branch/dirty + uncommitted count, pre-commit-hook presence, and open-constraint + prior-run counts. The pre-existing `request`/`model`/`provider` fields keep their names. Collection is LLM-free and network-free.
- **AC-8.2 (resolved, not raw)** `do "x" --max-turns 12` in a repo whose config says `maxTurns: 40` records turn budget **12**, and the selection source names the actual winner of flag > `COPPERHEAD_MODEL` > config > key-fallback. A repo with no schematic records `schematic: null` (key present).
- **AC-8.3 (probe degradation)** A failing environment probe (e.g. git branch unavailable) yields `null` for that field only; all other fields populate and the run proceeds — a metadata failure never aborts or alters a run.
- **AC-8.4 (three surfaces, one source)** `summary.md` contains an `## Environment` section whose values match the `run-start` event, and the CLI prints a header of ≤ 2 lines before the first turn showing at minimum: version, model + provider + selection source, stage `name (k/N)` when in a `create` pipeline, and turn budget.
- **AC-8.5 (run-end addenda on every path)** Every terminal branch (success, refusal, turn-budget, repair-cycles, provider error, stall, commit failure) emits a `run-end` event and a `## Run stats` summary section with: exit path (`done`/`refused`/`turn-budget-exhausted`/`repair-cycles-exhausted`/`commit-failed`/`provider-error`/`stalled`), turns used vs budget, repair cycles used vs budget, token totals + per-turn breakdown (with the cached and cache-written shares of input, `cachedTokensIn` and `cacheWriteTokensIn`, wherever the provider reports them; absent rather than zero where it does not; output tokens count thinking whether the endpoint reports it inside `completion_tokens`, as OpenAI does, or beside it under `completion_tokens_details.reasoning_tokens`, as Vertex AI does), and wall-clock duration; the CLI prints one final outcome line (exit path, verification, commit hash if any, duration, tokens).
- **AC-8.6 (commit failure is an outcome)** When the end-of-run git commit fails (e.g. `git add -A` exits 128 on an embedded repo), the run rolls back per the snapshot contract and ends with `exitPath: commit-failed`; `summary.md` is still written and names the git error; no unhandled stack trace reaches the user.
- **AC-8.7 (progress with tokens)** In plain mode, each turn's output is prefixed `[turn k/N · <in> in / <out> out]` with cumulative totals (compact `12.3k` formatting); tool results stay one line each.
- **AC-8.8 (interactive on a TTY)** With stdout a TTY and neither `--json` nor `--plain`: a bottom-pinned status line redraws in place (spinner while a provider call is in flight, elapsed time, turn counter vs budget, cumulative tokens); assistant text and tool results scroll above it; the final outcome line replaces it; cursor and status line are restored/cleared on exit including Ctrl-C. A renderer reused across runs (the `create` pipeline) renders every stage: each outcome line releases the status line and the next stage re-establishes it. Interactive chrome may use muted SGR color (copper accent, dim secondary text, green/amber/red for outcome); color is never required for correctness.
- **AC-8.9 (plain fallback)** With stdout piped, or `--json`, or the global `--plain` flag: output is line-oriented and contains zero ANSI escape sequences. With `--json`, progress lines go to stderr; stdout carries only the machine-readable result.
- **AC-8.10 (redaction holds)** A string matching `sk-[A-Za-z0-9_-]+` planted in any metadata field appears redacted in both the persisted `run-start` event and `summary.md` (extends AC-4.1 to the new surfaces).

### AC-16 · Deterministic schematic drafting (change: deterministic-schematic-drafting)

Placement, routing, and legibility are computed from the netlist rather than sampled from a model. The engine owns every coordinate; the model authors intent only.

**Engine — placement and routing**

- **AC-16.1 (reproducible placement)** The same IR drafted twice on machines with identical vendored symbol sources yields byte-identical `.kicad_sch` files.
- **AC-16.2 (on-grid by construction)** For any IR, every symbol origin and wire endpoint lies on the 1.27 mm grid, and the legibility checker's `off-grid` family reports zero findings.
- **AC-16.3 (drafts are legible)** A Tier C reference IR drafts to output with zero error-severity legibility findings.
- **AC-16.6 (unknown pin rejected)** An IR connecting `U1.99` when the resolved symbol has no pin 99 fails with a numbered finding naming U1, pin 99, and the symbol's actual pin range; the previous schematic is unchanged.
- **AC-16.7 (BOM mismatch rejected)** An IR part whose refdes is absent from BOM.md, or whose value differs from BOM.md's, fails validation naming the refdes and both values, before any placement runs.
- **AC-16.8 (power nets are never routed)** A power-class net reaching twelve pins draws one power symbol per reached pin and no wire spanning them.
- **AC-16.9 (undriven rail gets a PWR_FLAG)** A power-class net sourced only by a connector pin carries exactly one synthesized `PWR_FLAG`, and ERC reports no undriven-power violation.
- **AC-16.10 (declared no-connect passes ERC)** An IR declaring `U1.8` no-connect emits a `(no_connect …)` marker at that pin, and ERC reports no unconnected-pin violation for it.
- **AC-16.11 (report embeds check and score)** A successful draft's report carries the checker's findings (or a clean statement) and the score composite with its breakdown, without separate tool calls.
- **AC-16.31 (straight-through passives)** A series RC between two aligned pins, drafted within one group, puts both passives on the shared axis with zero bends in every wire of the chain.
- **AC-16.36 (series parts lie on the row)** A two-lead part whose run from an IC's side pin ends on a signal net is placed on that pin's row beside the IC, rotated so its near lead faces the pin and its far lead points away, one gap past the pin's stub; a horizontal-pinned two-lead part (diode, LED, fuse, switch) is oriented the same way, and may hang when its run ends on a rail or ground. Runs on rows one pitch apart do not overlap in x.
- **AC-16.37 (local runs are wired)** For every signal net, each cluster of endpoints within one group and within wire span of one another that routes cleanly is drawn as one wired run with one label, whatever the rest of the net does; a cluster that cannot be routed whole is drawn as its largest routable subset. A cluster of more than four endpoints is first narrowed to its largest set of endpoints bound to one anchor (a pin and the parts hung on it), the rest keeping stubs and labels. A net that leaves the group therefore still wires the part on its pin, however many parts hang there.
- **AC-16.38 (nets are coloured by function)** Wires and labels of every rail net share one colour, every ground net another, and every family of signal nets sharing a prefix before the first underscore (two or more members) a colour of its own from a fixed palette in family-name order; a lone signal keeps the theme default.
- **AC-16.39 (test points are terminals)** A one-pin test point is a probe, not a connector: it is never placed in the connector column. One whose net reaches an IC's side pin within one group lies on that pin's row straight out from the pin and is wired to it; when the row already carries a series part it hangs above the row beside the IC instead. A test point at the far end of a series run ends that run. A test point on a rail or ground net stands in a grid at its group's right end, past every other part, in reference order, in columns no taller than the group and centred on its height.
- **AC-16.40 (one axis per pin, level lanes)** Parts hung on one pin share one axis and meet the pin's row in one junction; the pins of one side of an anchor take lanes outward from the stub, a lane's range runs from its pin's row to its chain's end, drops on a side start below the side's lowest hung pin row and rises above its highest, and a hung part is wired to its pin whatever its lane's distance. A pin's lanes precede any part lying on its row.
- **AC-16.41 (connectors and switches anchor hangs)** After the group's ICs, each connector and switch claims the hangable parts on its pins as an IC does; a switch already hung on an IC pin anchors nothing.
- **AC-16.42 (a run may end in a transistor)** A series two-lead part whose far net has two endpoints, the other being a transistor's base or gate, ends the run with that transistor placed on the row, mirrored left-for-right when needed so the base faces the driving pin, collector up and emitter down; a transistor whose base or gate is on the pin's net lies on the row the same way. Transistors are not group anchors.
- **AC-16.43 (the far end of a run is a node)** Two-lead parts on the signal net at the far end of a series run whose other lead is on a rail or ground hang from the run's last part beyond its far lead, the first straight from the row's end and the rest on lanes past it, and are wired to it.
- **AC-16.44 (turned parts keep horizontal fields)** A symbol placed at rotation 90 or 270 stores its Reference and Value at angle 90, so KiCad draws them horizontally; the checker measures every property text at its stored angle plus the symbol's.
- **AC-16.45 (text keeps 0.8 mm of air)** Every engine clearance check that places a net label or a part's Reference or Value against other text, and the final sweep that settles power-symbol values, pads the candidate by 0.8 mm. Two relaxations are deliberate: a wired run's label with no padded point anywhere on its run takes the first point clear with a quarter pad, then with none, rather than stay on a body; and a power stub's preferred length is chosen against other rails' values unpadded, since the final sweep settles them. Outside those, two texts whose boxes touch are a collision.
- **AC-16.46 (flags read along the row)** A wired run's global flag is placed only at a horizontal wire end reading outward; when no such position clears anything the checker measures, every label of that net becomes a local label. A stub flag on a vertical stub reads horizontally when a horizontal draw clears. The checker treats only the wire behind a flag's tip as its attachment.
- **AC-16.47 (group boxes never intersect)** When two drawn group boxes intersect, a box crosses the frame, or a box has grown into the title block's corner, the sheet is re-tiled and drafted again: an overlap along a line of the wrap widens the right-hand group's tiling reserve, an overlap across the wrap widens the gap between wrapped lines, and an overflow shrinks the usable frame, each by the overlap plus a unit. At most three re-tilings per round and sixteen drafts in all, deterministically. When a box still crosses the frame or the title block's corner after the re-tilings and the intent pins no paper, the sheet is drafted again on the next larger paper (the re-tilings counted afresh), up to the largest paper; a draft kept with boxes still wrong names them in its notes.
- **AC-16.48 (rows minimise the stack)** The shelf-wrap keeps the groups' declared order and chooses the row breaks among consecutive runs that fit the width so the total height of the rows is minimal; a group wider than the budget is its own row.
- **AC-16.49 (columns as well as rows)** When no order-preserving row layout fits a sheet, the shelf-wrap tries the column-major layout: consecutive groups stack top-to-bottom into columns no taller than the usable height, columns are as wide as their widest group, and the breaks minimise total width. The draft notes say which was used.
- **AC-16.50 (the title block is a corner)** Content may extend into the title strip when every group box that reaches into it stays clear of the title block's own corner (KiCad's default title block: 110 mm wide and 34 mm tall at the frame's bottom right, the same size on every paper, never narrowed on small sheets; the legibility checker reserves the same rectangle); the sheet fit judges this on the group rects it wraps, and a box that has grown into the corner by the time the sheet is drawn is re-drafted as an overflow (AC-16.47).
- **AC-16.51 (a group fills its band)** Under a band budget, a group's columns are balanced to the lowest height at which they fit the band side by side in one pass (channel and facing-label widening included), so a wide flat group folds into a grid instead of wrapping onto bands; the column splitter never yields more chunks than the budget requires.
- **AC-16.52 (lanes start at the drawn labels)** The lanes beside an anchor start past the reach of the labels actually drawn on that side: a pin whose parts hang reserves only its run's name, and only when the net has endpoints outside the group.
- **AC-16.53 (the squeeze)** After the first draft the engine measures each cell's drawn extent (body, fields, and the wires, labels and power symbols of the runs on its pins, hung parts rolled up to their anchor; shared runs attributed only through the wires touching the cell's own pins), drafts again with cells sized from those measurements plus one unit of pad, and keeps a round only when the group boxes shrink by more than three percent with no more refused hangs than the kept draft, no larger sheet, no merged nets and the label-overlap budget kept; at most three rounds, and only when `COPPERHEAD_DRAFT_SQUEEZE=1` asks for them. `sheetFit.squeeze` always reports the rounds drafted and the box area before and after.
- **AC-16.54 (anchorless groups are shaped)** A group with no IC anchor is balanced to the lowest column height at which its columns fit side by side within two and a half times its square side, under any band budget.
- **AC-16.55 (rows are tighter than columns)** The vertical cell margin is two grid units; a pin facing up or down that carries a rail or ground reserves six units on that side; a hung chain's cell ends two units past the chain's power-symbol room; the power-symbol reserve is five units. Text gates are unchanged, so the tighter rows may not produce a collision.
- **AC-16.56 (space by real labels)** The label-extent estimate that spaces groups and columns omits the flag for a signal pin whose net stays inside the group, has at most the wired-run endpoint count, and ends otherwise only in two-lead parts or test points; every other signal pin keeps its flag reserve.
- **AC-16.57 (balanced column splits)** A column re-rowed into k chunks is split at the k−1 points that minimise the tallest chunk; only if that tallest chunk still exceeds the budget is the column filled greedily to the budget.
- **AC-16.58 (a bridge shares a lane)** A two-lead part between two pins of one IC hangs in the lane of the pin it is claimed from when that pin already has a hang, toward the other pin's row; the other pin's run reaches its far lead by a hook (row past the part, turn, back), a route candidate for two-stub clusters. With no lane to share it lies on the row.
- **AC-16.59 (shelf infill)** A cell of four or more pins with no lanes of its own, not a connector, moves from its column into the unused depth of another cell's side shelf when it fits below that side's lanes and label reach; the column it leaves narrows or disappears.
- **AC-16.60 (banks by rail)** Decoupling bank caps are ordered by rail then reference, and a bank row breaks before a rail whose caps would not all fit it.
- **AC-16.61 (boxes align, tight and latched)** Each group box is drawn around what it holds (bodies, pins and no-connect crosses, fields, power symbols, labels and wires) with two grid units of padding beside and below and the caption band above, every edge on the 1.27 mm grid. Wrapped rows form a grid (each column its widest box's width, each row its tallest box's height, shared left edges and tops) only when every column's boxes are within eight grid units of the column's widest and the grid fits the frame clear of the title block's corner; otherwise each row packs its own boxes and shares its top. Neighbouring boxes always stand four grid units apart: a row that would then run past the frame is never squeezed, the frame shrinks by the overflow and the sheet is tiled again (re-wrapped, or on a larger sheet). A box then stretches toward its row's height, its column's width, or (last in a short line) the layout's far edge only when that edge is within eight grid units; a box whose stretched edge would enter the title block's corner keeps its own size.
- **AC-16.62 (masonry wrap)** When neither rows nor columns in declared order fit a sheet, groups are dealt to k columns (two to four), each column stacking its own groups in declared order with columns opened in reading order; the narrowest deal that fits the usable height is taken, ties to the shorter. The deals are searched in reading order, cutting only branches that cannot beat the best deal found so far, so the search keeps the deal a full enumeration keeps; past 200 000 search nodes it keeps the best deal found by then, or deals the groups round-robin when it has none. The draft report names the shape, with k the number of columns drawn (`groups laid in k columns … each column stacks its own groups`).
- **AC-16.63 (the look)** A sheet whose groups wrapped is drafted a second time with each group's label reach set to what its box was measured to grow past its cells in the first draft, plus one unit, in place of the per-pin estimate. The second draft is kept when it passes the gates and fits the same or a smaller sheet with no larger box area; `sheetFit.look` records both sheets and the verdict, and a note names a sheet change.
- **AC-16.64 (one gap between boxes, a caption band)** After the group boxes have grown to their text and aligned, every box and everything drawn in it moves so that neighbouring boxes along and across the lines of the wrap are exactly four grid units apart, boxes of a row share their top and boxes of a column their left; drawn items are attributed to groups by the pins on their wired run before any move, and content moves by whole grid units. No drawn item of a group starts above the caption's bottom plus one unit. The look measures a box's growth above and below its cells as well as beside them.
- **AC-16.65 (group colours)** Every group box is drawn dashed in its group's colour over a tint of that colour, and its caption in the same colour: groups whose names read as power (power, LDO, regulator, buck, boost, supply, PSU, battery, charger, VIN, VBUS, or a voltage such as 3.3V) take one warm colour; connector, header, mounting, mechanical, STEMMA, Qwiic, jack, I/O, USB, debug, SWD, JTAG and test-point groups a neutral grey; and every other group the next colour of a fixed cycle in sheet order. The same intent is coloured the same way every time.
- **AC-16.66 (feedback around the amplifier)** An amplifier output tied to its own inverting input is routed before any other clustering of its net, as a loop that leaves one stub, passes the amplifier, and enters the other stub (tapping a stub one unit out, with a junction, when its end carries a hung part); of the variants that clear, the one crossing the fewest wires is drawn, and the loop carries no label of its own when the net continues past it (a net that is only the loop is named once).
- **AC-16.67 (feedback bridges)** A two-lead part between an amplifier input and the same unit's output is placed across the amplifier, above it from the upper input and below it from the lower one, and the amplifier's cell reserves room for it.
- **AC-16.68 (transistors anchor their base)** After ICs, connectors and switches claim their parts, each transistor not already on a row or hung claims the two-lead parts on its base or gate as a hang from the base row.
- **AC-16.69 (stacked stubs keep apart)** Two vertically stacked parts whose facing stubs carry different nets are pushed apart by whole grid units until the stubs, each with room for a flag reading along it, are at least a unit apart.
- **AC-16.70 (placement search)** After the rule-based draft, each connector with an unsettled pin (one whose wire bends in its first run, or ends in a label) is tried mirrored top to bottom and left for right, and each such two-lead part that is not a connector turned 90, 180 and 270 degrees, one at a time; a crystal and every part sharing a signal net with it are not tried. A sheet of more than 25 parts whose draft has no label on anything and no wire crossing is not searched (a smaller one, whose passes are cheap, is still searched for less wire). The search spends at most a budget of draft passes on trials, 60 up to 25 parts and shrinking with the part count (15 at 100 parts, never under 6, so the kept result is the same on every machine), taken in order of how many crossings the part's nets carry with intent order breaking ties, and notes when it stops early. A variant is kept when it has fewer labels on other labels, foreign wires or part bodies (bodies measured with the checker's text advance), else fewer wire crossings, else a lower cost (wire length plus 25.4 mm per label plus 2.54 mm per bend) by more than half a grid unit, on the same or a smaller sheet, with no merged nets, the label-overlap budget held, no more refused placements (for labelled nets too), a connector's rotation unchanged and no turned part standing with a ground pin above or a supply pin below its other pin. A crossing that remains is then tried with each of its nets labelled between column-placed parts, kept when the crossings drop. The kept orientations are drafted in full once, and that draft replaces the rule-based one only when it passes the same gates on the same or a smaller sheet and scores better; the report's notes name every kept orientation and labelled net.
- **AC-16.71 (routes cross the fewest wires)** A route is judged against the stubs of nets drafted after it (each two units longer than drawn) as well as the wires of nets before it; among clearing candidate shapes the one crossing the fewest foreign wires is taken, then the one with the fewest segments. Column-placed parts are wired only where the wire crosses no other net's wire.
- **AC-16.72 (neighbouring flags stack)** Two horizontal global flags on neighbouring rows (not on the same row) may touch edge to edge; every other pair of texts keeps 0.8 mm of air, and a power symbol's glyph is an obstacle to every name placed near it.
- **AC-16.73 (inverting stages drawn turned over)** An amplifier unit whose inverting input is a summing junction (fed back from the unit's own output, directly or through passive parts, and also fed a signal from elsewhere) is drawn mirrored top-to-bottom, inverting input on top, so its feedback lies over it. A part on the inverting input whose far side is a series chain ending on a rail, or that reaches the unit's own non-inverting input within one more part (a bootstrap), is not a signal: non-inverting stages and followers keep the symbol's library orientation. A passive part here has at most three pins, all passive (a resistor, capacitor, potentiometer, diode, or a log amp's transistor). Any other part on the inverting input (an analog switch, an optocoupler, an IC) is neither feedback nor a signal unless it is a connector or drives the junction from an output pin.
- **AC-16.74 (feedback clears the supply)** A feedback bridge (AC-16.67) on the side of an amplifier that carries a supply pin passes beyond that pin's power stub, symbol and name, and the amplifier's cell reserves the rows the stacked bridges need; no supply symbol is drawn on a feedback part.
- **AC-16.75 (leads are obstacles)** A routed wire meets a pin's lead (connection point to body) only at the connection point: it never crosses a lead or runs along one, whatever the pin's net.
- **AC-16.76 (fan-in rows)** Further independent series inputs into a pin that already carries a series run (runs ending at a terminal, a connector or an IC other than the pin's own, not internal nodes or feedback chains) lie on rows of their own stacked five rows apart away from the IC's other inputs, first reference on top, and are joined by one bus; stacked rows on one pin do not stagger each other.
- **AC-16.77 (straight hangs look one way)** A hang whose pin's net carries nothing else drops (or rises) straight from its pin's stub unless a pin lies in its own direction within its reach; a pin on the far side of the row does not push it into a lane.
- **AC-16.78 (power glyphs keep apart)** A power or PWR_FLAG symbol whose upright glyph would overlap a glyph already drawn, or come within 0.3 mm of another net's wire, turns to point along its stub away from its pin (its name moved past the glyph), then over, then sideways, taking the first that is clear; only the glyph turns, never the stub or its connection.
- **AC-16.79 (no dangling tails)** After routing, a wire segment whose free end meets no wire, pin, label or symbol while its other end rests on its own net's wiring is removed, until none is left; a feedback loop's tapped stub (AC-16.66) is drawn past the tap only when something meets its end.
- **AC-16.80 (spacing counts what is drawn)** A series run that ends at a terminal reserves no room for a far-end label; the label reach between two columns is measured past each cell's own shelf when no signal net joins them; and two such columns with nothing facing across the channel keep one cell margin between them instead of two.
- **AC-16.35 (parts hang on the pin they serve)** A vertical two-lead part whose net reaches an IC's side pin within one group is placed on that pin's row beside the IC, below it when entered through its top lead and above it through its bottom lead, with a series chain continued through two-endpoint links; every hangable endpoint of the pin's net hangs, so the net draws as one wired net with one label. A hang the clearance check refuses is drawn in a column and reported by name in the draft notes.

**Emission — determinism and fidelity**

- **AC-16.4 (byte-identical regeneration)** Drafting the same IR, committing, and drafting again leaves `git diff` over the schematic empty.
- **AC-16.5 (library upgrade is inert)** When the installed KiCad symbol library changes after a symbol was vendored, re-drafting the same IR is byte-identical to the pre-upgrade output, and `verify_symbols` reports the divergence between vendored and installed sources.
- **AC-16.12 (output loads in kicad-cli)** Every golden IR drafted in CI loads in `kicad-cli` without error, and ERC runs to completion.
- **AC-16.13 (connectivity matches intent)** Parsing a drafted reference IR yields a net list equal to the IR's connection list, with no-connect pins excluded.

**Legibility checker**

- **AC-16.27 (clean fixture is clean)** The checker reports zero findings at every severity on the well-drafted fixture schematic.
- **AC-16.28 (checker is inert)** Running the checker leaves the schematic's bytes unchanged and makes no subprocess or network call.
- **AC-16.29 (grid findings lead)** On a sheet with both `off-grid` findings and findings from other families, the `off-grid` findings appear before every other family in the report.
- **AC-16.30 (family can be disabled)** With `legibility.severity.crowding` set to `off`, no `crowding` findings are produced and the family is listed as disabled in the report.

**Scoring and the three-tier harness**

- **AC-16.14 (scoring is reproducible)** Two scorer runs on the same schematic produce identical metrics and composite.
- **AC-16.15 (error finding caps the score)** A sheet scoring well on every metric but carrying one error-severity legibility finding reports a composite capped below the Tier A floor, with the cap stated in the breakdown.
- **AC-16.16 (Tier A catches false positives)** A checker or scorer change that raises an error-severity finding on a Tier A sheet fails CI, naming the sheet and the finding.
- **AC-16.17 (Tier B catches detection regressions)** A change that stops a Tier B fixture's pinned finding from being reported fails CI, naming the fixture and the missing finding.
- **AC-16.18 (Tier C catches engine regressions)** An engine change that alters a Tier C output's bytes or lowers its pinned score fails CI with the file diff or the score delta.
- **AC-16.32 (aesthetic metrics are measured)** The breakdown reports axis-alignment ratio, spacing uniformity, straight-wire ratio, label alignment, whitespace balance, and pair symmetry as individual metrics with their weights and contributions.
- **AC-16.33 (wiring style is measured)** The breakdown reports `pin-attachment` (share of two-pin parts with a pin wired, through endpoint and T joins, to another part's pin), `island-parts` (share of two-pin parts whose every pin ends in a label or nothing), `power-symbol-economy` (power symbols per part) and `labels-per-part` as individual metrics; a resistor wired to an IC pin scores attachment 1 and a resistor hung on two labels scores 0 with islands 1.
- **AC-16.34 (style composite is convention-free)** The report carries a wiring-style composite computed from the AC-16.33 metrics, crossings per wire and the straight-wire ratio only; it is never capped by legibility findings, so a sheet with no group rectangles and an engine draft of the same circuit compare on one scale, and `copperhead score schematic --file <sheet>` reports it for any sheet without a repo.

**Agent loop and create pipeline**

- **AC-16.19 (model authors no geometry)** When the schematic stage completes in drafting mode, every geometry element was written by the engine and the transcript holds no `edit_file` call against the schematic.
- **AC-16.20 (stale draft does not complete the stage)** When the schematic on disk does not match a re-draft of the current IR, `create` reports the stage contract as unmet with a resume hint to re-draft, and does not advance.
- **AC-16.21 (score is recorded)** A schematic stage completing with an engine-drafted sheet records the score composite and per-metric breakdown in the run summary.
- **AC-16.22 (illegible sheet does not complete the stage)** When the stage's run succeeds with symbols present and drift clean but the checker reports error-severity legibility findings, `create` reports the contract as unmet with finding counts by kind, does not advance, and a re-run resumes at the schematic stage.
- **AC-16.23 (hand edit is redirected to the IR)** An `edit_file` call against an engine-drafted schematic during the schematic stage is refused naming `draft_schematic` as the correct path, and no file changes.
- **AC-16.24 (`finish` refuses while illegible)** Calling `finish` with outcome "done" while error-severity legibility findings remain lists them as unmet obligations, and the run does not conclude as done.

**CLI surface — legibility never gates `check`**

- **AC-16.25 (illegible schematic still exits zero)** `check` on a repo with error-severity legibility findings but clean ERC and DRC prints them under a legibility heading and exits 0.
- **AC-16.26 (score rides along without gating)** `check --json` on a repo with a drafted schematic and a low composite carries the `score` object with composite and breakdown, and the exit code is unaffected.

### AC-18 · Stage recovery (change: harden-stage-recovery)

- **AC-18.1** `finish` with outcome `refuse` and a blocker `{kind: "constraint-conflict", constraint, required, found}` whose key is registered ends the run refused with that blocker verified on the result; the summary's refusal section names the key, the required value and the failing candidate.
- **AC-18.2** A blocker naming an unregistered key yields no verified blocker; the summary records it as an unverified claim and the caller treats the refusal as one without blockers.
- **AC-18.3** A run that writes `docs/BOM.md` and then refuses restores the tree byte-identical, leaves a `copperhead failed run <run-id>` stash entry holding the file, and prints the stash ref; a clean refusal leaves no entry (AC-15.17).
- **AC-18.4** The `claude-code` provider reports `input_tokens: 2`, `cache_read_input_tokens: 41000`, `cache_creation_input_tokens: 1500` as 42502 input tokens.
- **AC-18.5** A result reporting only `input_tokens: 900` is counted as 900.
- **AC-18.6** Every stage attempt that does not complete its stage logs a start line (`running (attempt n/m)`), a line naming its cause and a line naming the action taken, in that order, and records cause and action in its `summary.md`.
- **AC-18.7** A first part-selection attempt refusing with a verified blocker starts no second attempt and makes no diagnosis call; the terminal shows the decision block naming the key, the required value, the failing candidate, attempt 1 and the document the constraint was recorded from; `create` exits non-zero with spec-seed and architecture still committed.
- **AC-18.8** A refusal citing an unregistered key, with turns to spare (fewer than 80% of its budget used), is cause `other`: the supervisor is consulted, its verdict decides the retry, and the retry keeps the budget.
- **AC-18.9** With a starting budget of 40 and `maxStageRetries` 3, successive exhaustions run attempts 2, 3 and 4 at 60, 90 and 120 turns.
- **AC-18.10** An attempt that ends as `provider-error` and is retried keeps the previous attempt's budget.
- **AC-18.11** A part-selection retry after an exhausted first attempt starts with the first attempt's `docs/BOM.md` on the tree, and the recovery guidance names it as restored.
- **AC-18.12** A schematic-stage retry starts from the pre-stage tree, with the failed work only in the stash entry.
- **AC-18.13** The cost table's column header is `Replayed` and a run that made every model call live ends with `0% turns replayed`.
- **AC-18.14** A part-selection retry runs with every file inherited from earlier attempts counted as touched, whether this apply changed its bytes or a previous one did, so `finish` with outcome `done` is refused until `check_drift` has run clean on it; a restored constraint registry reopens the revisit obligations of each constraint it holds beyond HEAD.
- **AC-18.15** A part-selection stage that stops after a retry restored the first attempt's draft leaves the tree at its pre-stage state with the draft in the last attempt's stash entry, and a re-run of `create` runs the stage again instead of committing the draft as already complete.
- **AC-18.16** A part-selection attempt that refuses with no verified blocker at turn 37 of 40 is cause `turn-budget-exhausted`: the cause line and the attempt's `summary.md` read `turn-budget-exhausted (refused at turn 37 of 40)`, the supervisor is consulted once, and the retry runs with 60 turns.

### AC-19 · Structured part selection (change: structured-part-selection)

- **AC-19.1 (manifest is the stage-3 artifact)** Part selection writes `docs/parts.intent.json` with one entry per refdes; an active entry carries ref, value, group, libId, footprint, mpn, rationale and verified; a passive entry may give `package` instead of ids and the engine fills the canonical symbol and stock footprint; an `offBoard` entry needs neither; `substitutions` carry ref, wanted, chosen and reason.
- **AC-19.2 (`draft_bom`)** The tool validates the manifest against this machine's libraries and renders BOM.md when clean. Each finding names the refdes and the fix: shape and grouped refdes, value-not-description, missing ids or MPN on an active part, a lib_id that does not resolve (nearest installed lib_ids), a footprint that does not resolve (closest installed ids), symbol pins without pads or pads without pins (the same check as the IR validator), a group that is not a SUBSYSTEMS.md heading, a substitution whose entry does not carry the chosen part. Findings leave BOM.md untouched; invalid JSON writes neither file; a library not installed anywhere is reported as the user's stop and does not block the stage.
- **AC-19.3 (one validator, three callers)** The stage completion check, a finish-time stage gate and the contract-gap message all call the same validator: complete means the manifest validates clean and BOM.md equals its render. The MPN column is never read; every MPN unverified still completes. `finish` is refused in-run with the gap. Without a manifest, a resumed run completes on resolvable footprints alone.
- **AC-19.4 (render)** BOM.md is the deterministic render: the canonical five columns plus Symbol, a header line naming the manifest, `(UNVERIFIED)` on unverified MPNs, `(off-board)` in the Footprint cell, `(no part)` in the MPN cell, a Substitutions section. Existing readers (drift, `export bom`, `explain`, the IR cross-check) see the same rows as a hand-written table, and an off-board row is no footprint, never a miss; the pre-schematic stop, populate and drift skip it.
- **AC-19.5 (drift)** With a manifest, `check` reports a BOM.md that differs from its render as drift naming the refdes and cell, LLM-free and network-free; a repo without a manifest is unchanged.
- **AC-19.6 (stage 4 reads the manifest)** With a manifest, an IR part may give its ref alone and inherits libId, value, footprint and group; a field that disagrees, a ref the manifest lacks, or an off-board ref in the IR is a finding naming the manifest; the BOM.md cross-check is skipped; the entry dossier resolves each recorded lib_id exactly and omits passives and off-board entries. Without a manifest, stage 4 is unchanged.
- **AC-19.7 (prompt)** The stage-3 prompt states the design task, the manifest and `draft_bom`; it requires no per-part `search_symbols`/`symbol_pins`/`check_footprints` calls and does not restate the table format.
- **AC-19.8 (library cache)** Symbol pin tables and footprint pad sets are cached by (file, mtime) in process and under the gitignored `.copperhead/cache/`; a changed file invalidates its entries, a corrupt store is ignored and rebuilt, and the store survives the agent loop's rollback of a failed run.
- **AC-19.9 (board features have no MPN)** An entry with `noPart: true` (a mounting hole, a fiducial, a pad test point) needs no `mpn` and is otherwise validated like any on-board part; `noPart` with an `mpn`, or with `offBoard`, is a finding naming the refdes; the render writes `(no part)` in the MPN cell and readers flag the row `NO_PART`, never `MISSING_MPN`.
- **AC-19.10 (supplier export of the render)** With a manifest that parses, `export bom` reads parts from the manifest (BOM.md must be its render, else the export refuses as drift); with none it reads BOM.md, with a note naming `parts import`; an existing manifest that does not parse refuses the export and never falls back to BOM.md. Reading a version 1 manifest gives exactly the rows its render gives. BOM.md is read only from Refdes-headed tables, so the Substitutions table adds no order line; the exported part number is the MPN without its `(UNVERIFIED)` annotation, with the row still unverified; a no-part row is in no export and raises no warning; an off-board row is in the DigiKey and Mouser carts and excluded from the JLCPCB assembly BOM with a notice; a placeholder MPN or LCSC cell is no part number, and markdown decoration (a link, backticks, emphasis) in an MPN, Footprint or LCSC cell is not part of it, and a row with an LCSC number but no MPN stays on the JLCPCB assembly BOM with a notice and is excluded from the carts; an LCSC cell holding one LCSC number beside a note or in a product URL is that number, and any other text (`pending`) is written as it is but orders nothing, joins no rows and is named in a notice; JLCPCB rows without an LCSC number group by MPN, and MPN/LCSC disagreements in BOM.md are warned about, never repaired.
- **AC-19.11 (invalid manifest is reported)** A `docs/parts.intent.json` that exists but does not parse is reported, never treated as absent: `check` lists it as drift with the reason, and schematic intent validation reports it instead of falling back to the BOM.md cross-check.
- **AC-19.12 (writing the manifest opens the drift gate)** Any tool that writes `docs/parts.intent.json` (`draft_bom` with `manifest_json`, `edit_file`, `write_file`) opens the drift obligation, including when `draft_bom` then reports findings and leaves BOM.md alone. `check_drift` clears it only when the manifest parses and BOM.md is its render, and it checks that even when no schematic is configured; `finish` refuses while it is open.
- **AC-19.13 (an empty manifest selects nothing)** A manifest whose `parts` list is empty is a validator finding: `draft_bom` reports it and renders nothing, and part selection does not complete on it, although a header-only BOM.md would match its render.
- **AC-19.14 (manifest drift needs no schematic)** With no schematic configured, `check` and the `sync` verify phase still compare the manifest with BOM.md: a manifest that does not parse, a missing BOM.md, or a hand-edited render is reported, and `check` exits 1. A repo with no manifest is unchanged.
- **AC-19.16 (manifest version 2)** `parseManifest` accepts version 1 and 2 and refuses any other with the supported versions named; a version 2 component (AC-19.29) may carry `category` (capacitor, resistor, inductor, ferrite, diode, led, transistor, ic, crystal, oscillator, connector, switch, relay, fuse, thermistor, varistor, optocoupler, buzzer, battery, module, mechanical, other), `manufacturer`, `specs`, `suppliers` (`{supplier: jlcpcb|lcsc|digikey|mouser|other, partNumber}`), `alternates` (`{manufacturer, mpn}`), `singleSource` (the reason there is no second source), and the fields of AC-19.24; an entry may carry `dnp`. A version 1 manifest is read, validated and rendered exactly as before, whatever extra keys it carries.
- **AC-19.17 (one category registry)** One table names each category's refdes prefixes and its typed fields (quantity with unit, percent, ppm, count, enum, text, closed range, and a rating with its test conditions such as `45mΩ @ 4.5V`): those always required, those required for one value of its discriminator (a capacitor's `technology`), and optional ones; every rule is applied by iterating it, with no per-category code. A missing `category` is inferred from the refdes prefix's usual meaning (`D` a diode; an LED on `D` states `led`, and an import reads it from an LED footprint), and from none where there is no usual one (`X`, a crystal or an oscillator); a stated category that does not fit the refdes prefix is an error, never a silent choice.
- **AC-19.18 (units are read, never guessed)** Ratings parse with SI prefixes (`µ`/`u` alike), RKM notation (`4K7`, `4R7`, `2n2`), fractions (`1/4W`), `±`/`+/-`/asymmetric tolerances and spacing; values are held in base units without float dust, so `4K7` and `4.7k` are one rating. A unit may be left out only where nothing else is meant (a resistance; a capacitance or inductance with its prefix); `M` is refused on a capacitance, a prefix the unit does not use is refused, as is a number starting with a zero (`01W`), and an unparseable rating is an error naming how to write it. A capacitor's or inductor's tolerance may be in its own unit (`±0.25pF`), an AC rating is its own field (`voltageAc`), and a minus sign is read only on the ratings of a P-type transistor. A rating that depends on test conditions is refused without them, with the exact rewrite, and a range must state both ends, joined by `..`, `to`, `~` or an en dash (`-40°C–125°C`). A primary rating stated in `specs` that disagrees with the one in the Value cell, alone or among other text (`22k 1%`), is an error. A comma between digits in a Value cell (`4,7k`, `0,1uF`) may be a decimal point or a thousands separator, so the Value gives no reading, and on a part whose category has a primary rating it is an error naming how to write it. A comma beside a chip size (`0402,100nF`, `0R01,2512`) only separates the two and is no such comma.
- **AC-19.19 (errors versus gaps)** Version 2 part data yields errors (an unknown key, with the nearest known key; an unknown or prefix-conflicting category; an unreadable spec; an unknown supplier; a JLCPCB/LCSC number that is not `C` and digits, or two different ones; two numbers for one named distributor; an alternate that is the part itself, or worse than it in a stated rating; a placeholder; `singleSource` beside alternates; `noPart` with a component) and gaps (an empty or placeholder `value`, which is required and so cannot be left out; no category, MPN, manufacturer, footprint unless off-board, supplier, alternate or `singleSource`, or a required spec). A `noPart` entry has no gaps. The stage-3 validator reports the errors as findings; `draft_bom` counts the gaps by kind in its notes and they never block it.
- **AC-19.20 (export gate)** With a version 2 manifest, `export bom` refuses on any error, whatever the flags, and on any gap unless `--allow-incomplete` is given, which prints one `INCOMPLETE` warning per gap and exports; the CSV formats are unchanged; `--json` carries each part's structured record. The `create` stage-6 JLCPCB file is written from the manifest when it parses and from BOM.md when there is no manifest, and never fails the stage; when the manifest has an error or does not parse, the stage prints why, writes no file and removes an earlier one.
- **AC-19.21 (`parts import`, `parts check`, `parts render`)** `parts import` writes a version 2 manifest from BOM.md (or upgrades a version 1 manifest) and re-renders BOM.md: grouped refdes rows split one entry per refdes, rows with one MPN share a component (named by its MPN, else its LCSC number, else its first refdes; the three are never confused, so a refdes `C1525` does not join the part with LCSC number C1525, and an id already taken gets a suffix such as `C1525#2`), a row is `verified` only when it is not flagged UNVERIFIED and names an MPN or LCSC number, symbol ids come from the schematic, a test point with nothing to buy becomes `noPart`, ratings are read from Value cells and spec columns only when one field can hold them (anything else is left empty and listed; a Value with a comma between digits gives none), and before writing it requires every supplier export, with and without unverified rows, to be identical to the one from its source with grouped rows split (a BOM.md export counts `C5-C8` as one part, the new manifest as four; the note says so), apart from a maker or LCSC number that one row of an MPN states and another leaves blank, which the component gives both rows and the note names. It writes nothing when rows with one MPN give two LCSC numbers, makers, values or verification marks, naming both. It writes nothing when an LCSC cell is not one LCSC number, naming the row. It writes nothing on a refdes it cannot read or one in two rows, refuses to replace a version 2 or unreadable manifest without `--force`, keeps every file it replaces under `.copperhead/backups/<time>/` (a directory git ignores), writes the manifest and BOM.md together or neither, naming the backups when a write fails, and writes nothing with `--dry-run`. `parts check` exits 1 while the manifest is absent or invalid or has any error or gap; `parts render` rewrites only a BOM.md that differs from the render, backing it up.
- **AC-19.22 (conditioned ratings)** A field whose rating depends on a test condition is written `<rating> @ <condition>[, <condition>]` (`45mΩ @ 4.5V`, `1.2A @ 100kHz, 105°C`), conditions in any order. Leaving one out is an error giving the rewrite. Two such values compare only when every condition is equal; otherwise the result is unknown, never a match or a mismatch.
- **AC-19.23 (kinds of part)** A category with a discriminator (a capacitor's `technology`, a diode's `type`) requires further fields, and narrows the values of some, by its value: an `mlcc` needs a dielectric from the ceramic classes, an n-channel MOSFET needs `rdsOn` and `vgsTh`. The registry of fields is published as the parts manifest reference on the docs site, generated from the code.
- **AC-19.24 (requirements)** A version 2 manifest may carry `requirements` (`tempRange`, `qualifications`, `rohs`), and entries `tempRange`, `qualifications`, `msl`, `rohs`, `lifecycle` and a supplier `packaging`. Against a requirement, an orderable part that states nothing is a gap (a `dnp` part is not asked), a narrower range or `rohs: false` is an error, and a missing qualification is a gap. An AEC standard is asked only of the kinds of part it covers (`Q100` ICs, `Q101` discretes, `Q200` passives), a better grade meets a lower one, and covered parts that no required standard reaches are named in a warning. A `lifecycle` of `obsolete` is an error; `nrnd` and `ltb` are warnings. An unknown key at the top level, or in a supplier, an alternate or `lifecycle`, is a finding.
- **AC-19.25 (alternates are compared)** An alternate may state `specs`, `tempRange` and `qualifications`. One comparator, driven by the registry's rule for each field (equal, at least, at most, contains, or a list of grades that may replace it), answers match, mismatch or unknown. A mismatch is an error naming both values, as is an alternate rated differently in two places or stating a value its kind of part cannot have; unknown is carried in `--json` and never counted as a pass.
- **AC-19.26 (one part is one component)** Two components whose MPNs are equal ignoring case and spacing are an error naming both, as is one LCSC number on two components; entries that share a component must state one rating in `value`; differing footprints are a warning, since one part can go on two land patterns, and so is one rating written two ways (`10k`, `10k 1%`), which gives two JLCPCB lines; an `mpn` carrying a note or markdown is an error. Manufacturer names are compared through an alias table and printed as written; the same MPN from another maker is a valid alternate. MPNs that differ only by `O`/`0` or `I`/`L`/`1` are a warning. A placeholder (`TBD`, `-`, `unknown`) in any field but `value` is an error; in `value` it is a gap, and a `noPart` entry's `value` is not checked.
- **AC-19.27 (the manifest agrees with the schematic)** With a version 2 manifest, `check` reports as drift, per refdes and naming both values: fitted or not (`dnp`), an orderable part excluded from the BOM, an `MPN`, `Manufacturer` or `LCSC` symbol field that differs, a pin with no pad, a stated `pinMap` that gives a pin another terminal than the symbol does, and a stated `case` that is not the footprint's. Pads that cannot be checked because the footprint's library is not installed, and a `pinMap` whose symbol names no terminals, are notes. A sheet's flags cover every part under it. Absent symbol fields are not drift, neither file is rewritten, `draft_schematic` draws a `dnp` part as not fitted, and `sync` never proposes changing the manifest to match a symbol's field.
- **AC-19.28 (schema, order and hash)** `parts schema` prints the JSON Schema (draft 2020-12) generated from the registry and shipped as `schemas/parts-intent.v2.schema.json`; a test fails when the two differ, and the schema never refuses a manifest the validator accepts. Every writer of the manifest puts keys in one order, nested objects included, components in id order and entries in refdes order; `parts render` writes only BOM.md. `parts check --json` and `export bom --json` carry the SHA-256 of the manifest's RFC 8785 canonical form; BOM.md does not, so a change it does not show leaves it current. A `dnp` entry is in no supplier file and is listed as not fitted; order lines of a version 2 manifest group by MPN ignoring case and spacing.
- **AC-19.29 (components, and values read from the design)** A version 2 manifest states each part once, in the top-level `components` map by id, and each entry names its part in `component` and keeps only what belongs to its place on the board (`ref`, `value`, `group`, `package` or `libId` and `footprint`, `rationale`, `dnp`, `offBoard`, `noPart`). An unknown component, and a part field on an entry or an entry field on a component, are errors saying where it belongs; an orderable entry with no component is a gap; an unused component is a warning. One fault in a shared component is one finding naming its refdes. Refs in a version 2 manifest are compared case-insensitively, so `R1` and `r1` are a duplicate refdes. A category's primary rating is read from `value` (a thermistor's B-value there, `3950K`, is never read as its resistance), and a connector's positions, rows, pitch and orientation from a footprint name that gives them; a spec that states otherwise is an error naming both.

### AC-22 · Copper pour fills (change: refill-zone-fills)

- **AC-22.1 (first fill)** The zone fill refresh, run on a KiCad 8-format board whose GND pours on F.Cu and B.Cu have outlines and no fill, returns text with fill data in both and both marked filled; the text outside the zones is byte-identical, the `(version 20240108)` header included, and the board on disk is unchanged. Fills are computed by kicad-cli on a scratch copy and only each zone's fill blocks are spliced back, matched by uuid (or tstamp).
- **AC-22.2 (project rules)** The scratch copy sits beside copies of the project's `.kicad_pro` and `.kicad_dru`: with a project clearance wider than the zones' own, a plain DRC of the refreshed board in place reports no clearance violation involving a zone.
- **AC-22.3 (real thickness)** A KiCad 8-format zone written without `(filled_areas_thickness no)` gains it, so KiCad does not read the new fill as a legacy one, and DRC in place reports no clearance violation involving it.
- **AC-22.4 (stable)** A refresh of the refresh's own output with the same kicad-cli reports no change and returns byte-identical text.
- **AC-22.5 (zones without an id)** A zone with no uuid, with one that repeats an earlier zone's, or with an id KiCad would replace on load (anything but a uuid or a KiCad 5 eight-digit tstamp), first gets a deterministic uuid derived from its text, the same on every refresh, and so does a footprint that holds a zone and has none (or repeats one, or has such an id); that is the only change allowed outside fill data. Ids are matched as KiCad keeps them, a uuid in lower case and a tstamp expanded to a uuid, so an upper-case uuid or a tstamp stays as written.
- **AC-22.6 (splice read back)** Before returning a changed board, kicad-cli loads and saves the spliced text without refilling (`pcb upgrade --force`); a pour whose fill flag or fill data comes back different from KiCad's own refill, such as a KiCad 8 zone left without `(filled_areas_thickness no)`, fails the refresh naming that pour. Without `--force`, a DRC of the spliced text with more findings of any type than KiCad's refilled copy fails it instead. A pour KiCad dropped fails it, named; a rule area is left as it is. A board that stores teardrops as zones (KiCad 8 and 9) is not refilled at all, as if refill were unavailable (AC-22.7), and the refresh says why: KiCad's refill regenerates teardrops, so its fills would cut into the teardrops the board keeps.
- **AC-22.7 (older kicad-cli)** When `kicad-cli pcb drc --help` lacks `--refill-zones` or `--save-board` (KiCad 9), the refresh fills the scratch copy with KiCad's own Python instead: the `pcbnew` module beside `kicad-cli` (or `COPPERHEAD_KICAD_PYTHON`), of the same KiCad release, runs the same zone filler and saves the copy, and a plain DRC of it is the refilled report. When there is no such Python either, the refresh says zone refill is unavailable, names KiCad 10 and `COPPERHEAD_KICAD_PYTHON`, and runs no refill. A board with no copper pours runs no kicad-cli at all.
- **AC-22.8 (a move into a pour)** An unlocked run that moves a footprint into a filled GND pour with `move_footprint` and calls `run_drc` gets the board written with refreshed fills and a DRC with no short or clearance from the old fill; the board's version header is unchanged.
- **AC-22.9 (a pour the agent adds)** A GND zone added with `edit_file` holds fill data after `run_drc`, and the pads it covers no longer count as unrouted.
- **AC-22.10 (read-only otherwise)** Before edits unlock, or on a board the run has not touched, `run_drc` leaves the board's bytes unchanged; when its DRC fails and a refreshed copy has fewer findings, the result names the stale pours, how many findings they cause, and `fill_zones`. A failing board whose fills are current gets no such note. Findings count alike on both sides, library-intrinsic ones included, and a board unchanged since the last check is not refilled again to repeat it. A skill with no mutation tool (`generate_report`) never writes the board through `run_drc`, even after the run edited it, and such a DRC of a board the run edited feeds the report only: it does not count as the run's DRC, so `finish` still waits for the run's own `run_drc`.
- **AC-22.11 (no reopened obligation)** A refill by `run_drc` invalidates the last DRC result but reopens no drift or ERC obligation the run had closed (the commit path writes the changelog entry for every touched file, the board included); `finish` succeeds once that DRC passes. A board whose text and rule files are unchanged since its last refresh is not refilled again.
- **AC-22.12 (rollback)** A run whose `run_drc` refilled the board and that then fails leaves the board byte-identical to the board it started with, fills included.
- **AC-22.13 (`fill_zones`)** The tool is absent until edits unlock. On a board the run has not touched it writes refreshed fills, the board counts as touched, and `finish` refuses until `run_drc` passes; on current fills it says so and writes nothing; without refill support it fails, saying why.
- **AC-22.14 (unrouted baseline on filled pours)** A run starting from a board whose stored GND fill joins a pad that a fresh fill cannot reach, which edits elsewhere and calls `run_drc`, gets no `unrouted_increase`: the starting count is taken on the refilled starting board (AC-15.39). When the refill of the edited board fails, that `run_drc` counts stored fills and is held to the starting board's stored fills instead.
- **AC-22.15 (export)** `export_outputs` writes nothing under `outputs/` while a copper pour has no fill or a fill a refresh would change, and names the pours and `fill_zones`; without refill support it still refuses unfilled pours, a pour the run drew already marked `(fill yes` among them (a zone KiCad filled to nothing, as the run found it, is not one). Once the fills are current it exports.
- **AC-22.16 (`check`, stale)** `check` on a board with a pad moved into a GND pour without a refill exits non-zero on the DRC failure, prints that the pour fills are stale and how many findings they account for, and leaves the board's hash unchanged; `check --json` reports them under `drc.fills` (`stale`, `staleAccountsFor`, `staleZones`).
- **AC-22.17 (`check`, unfilled)** `check` names each copper pour with an outline, no fill data and no fill flag (KiCad marks a pour it filled to nothing as filled), and lists it under `drc.fills.unfilled`, without changing the exit code DRC and the other checks give. A passing board, or a failing one without pours, costs no extra kicad-cli run.

### AC-24 · Delegated board routing (change: add-autoroute-stage)

AC-23 is held by the open placement change (#497).

- **AC-24.1 (routing a placed board)** The router routes a placed, unrouted board on a scratch copy beside the project's rule files and returns its text, its unrouted count and DRC; new tracks on a net class's nets have that class's width; the design file is unchanged.
- **AC-24.2 (no network)** Routing completes, or fails for a reason other than the network, with networking disabled.
- **AC-24.3 (only new copper)** The routed text differs from the original only by inserted tracks, arcs and vias and refreshed pour fills; every footprint and every other line, the version header included, is byte-identical.
- **AC-24.4 (existing copper kept)** On a board with hand-routed tracks, those tracks are byte-identical in the result and only the remaining connections are routed.
- **AC-24.5 (bad splice refused)** When the spliced text read back through KiCad has more unrouted connections or findings than the routed copy, routing fails naming the difference and returns no text.
- **AC-24.6 (no Java)** Without a Java runtime, routing reports "router unavailable", names Java and the version it needs, and exports nothing.
- **AC-24.7 (no router configured)** Without a router jar, routing reports "router unavailable" and names `router.freeroutingJar` and `COPPERHEAD_FREEROUTING_JAR`.
- **AC-24.8 (hung router stopped)** A router that exceeds `router.timeoutSec` is killed, routing fails naming the timeout, and the design file is unchanged.
- **AC-24.9 (run identity)** A completed route carries the router version, threads, pass limit, and the DSN and SES hashes.
- **AC-24.10 (placement then routing)** After the agent's placement passes DRC with a router available, the pipeline routes the board and DRC runs on the routed board.
- **AC-24.11 (no routing on a failing placement)** An attempt that ends with DRC failing never reaches the router.
- **AC-24.12 (routed completes)** With no unrouted connection and no DRC finding added by the route, the stage completes, and Draft quality names the router and its version.
- **AC-24.13 (clean partial completes, labelled)** A route that leaves connections unrouted and adds no DRC finding is written and committed, Draft quality states the unrouted count and names each connection, and the stage completes. A route that adds a finding, or connects nothing while connections are left unrouted, writes nothing, and the next attempt's prompt names what is left; a board whose pours only connect it once refilled is written refilled, labelled and committed. A routing commit whose CHANGELOG entry cannot be written is not made, and the placed board is restored.
- **AC-24.14 (exhaustion keeps the verified board)** When every attempt's route adds a finding or makes no progress, the stage ends on the last verified board.
- **AC-24.15 (labelled ratsnest)** Without a router, the stage completes unrouted, with Draft quality naming the missing piece, the install hint and the unrouted count. A section that leaves any of these out, or states a count other than the board's, does not complete the stage.
- **AC-24.16 (unlabelled draft)** Without a router, a Draft quality that does not say so does not complete the stage, and the gap says what to write.
- **AC-24.17 (budget becomes a rule)** A track-width constraint with `nets` that their net class does not meet keeps the router from running and is named in the attempt's result.
- **AC-24.18 (rule reaches the copper)** With those nets in a class of the required width, every new track on them is at least that wide.
- **AC-24.19 (layout constraint names nets)** `record_constraint` with `kind`, `min` and `nets` stores them and opens the usual obligations.
- **AC-24.20 (unknown net refused)** A constraint naming a net the schematic lacks is refused, naming it, and the registry is unchanged.
- **AC-24.21 (`auto_route` gated)** `auto_route` is absent until a change is approved.
- **AC-24.22 (re-route)** `auto_route` on a board with unrouted connections writes the routed board with every earlier byte kept, marks it touched, and `finish` waits for `run_drc`; with no progress, or a route that adds a DRC finding, it writes nothing and says why. On a board with nothing unrouted it does not run the router and writes nothing; a board whose pours only connect it once refilled is written refilled. Findings the board had before routing do not block it.
- **AC-24.23 (no router, no write)** `auto_route` without a router leaves the board unchanged and names what to install.
- **AC-24.24 (rollback)** A run that routed and then fails leaves the board byte-identical to its start.
- **AC-24.25 (recorded)** Every router run records version, threads, passes, both hashes, unrouted counts and outcome in the run's transcript, and in its summary when the run writes one.
- **AC-24.31 (finished placement first)** `auto_route` in a run whose edits have added DRC findings the board did not have at the start of the run (silkscreen, and findings inside a single library footprint, aside) does not run the router, writes nothing, records the run as blocked, and names the added findings.
- **AC-24.32 (re-route after a move)** When copper `auto_route` routed earlier in the same run is left dangling or shorting by moved parts, `auto_route` removes that copper, routes the board again without it, and writes the result when it connects something; copper the board had at the start of the run is never removed. When existing copper comes back from the router's import on another net, the refusal says so, rather than that the router changed it.
- **AC-24.26 (`doctor`)** `doctor` reports pcbnew Specctra support, Java and the router jar, each with an install hint, as optional: a missing router never makes it exit non-zero.
- **AC-24.27 (`check` never routes)** `check` starts no router or Java process, leaves the board unchanged, and reports the unrouted count.
- **AC-24.28 (`copperhead route`)** `copperhead route` reports the route of the configured board without writing it; with `--write` it writes only a route that made progress and adds no DRC finding. `--json` carries the outcome, the unrouted counts and connections, the copper added, the findings added and the router identity. It exits 0 only for a full, clean route, and 2 when no router can run. "Clean" means the route adds no DRC finding, matched finding by finding against the board before routing; findings the board already had do not change the exit code, as they do not block `--write`. With `--write` it also runs ERC on the configured schematic and reports the result (`erc` in `--json` and the run's transcript); routing does not change the schematic, so ERC findings are reported and do not block the write.
- **AC-24.29 (power widths)** A power net still in the Default class is routed at the widest of the board's predefined widths (twice the class's width without any) that fits its smallest pad, up to 1 mm. A net in a class of its own keeps that width, and the result names the nets widened and the power nets left at the minimum.
- **AC-24.30 (ground vias)** Unless `router.groundVias` is false, a ground pour filling two or more layers is stitched with a grid of through vias where it covers them on two or more layers, and a piece of pour touching nothing of its net is joined to its net on another layer; the step adds no DRC finding, or is undone.

### AC-5 · Viewer (Phase 2 — only if built)

- **AC-5.1** `copperhead watch` serves on localhost; page shows current schematic SVG within 2 s of load.
- **AC-5.2** During a `do` run, the SVG re-renders without manual refresh after each file mutation; ERC/DRC status chip updates red→green.
- **AC-5.3** Before/after toggle flips between pre-run and current render.
- **AC-5.4** Agent plan/edit/verify turns stream into the left pane as they happen.

### AC-6 · Submission readiness (hard gate, 5:30 PM)

- **AC-6.1** Repo is public; README quickstart works on a clean machine (fresh clone, `npm i -g .` or `npx`, kicad-cli present) — actually tested, not assumed.
- **AC-6.2** One full recorded run (screen capture) exists locally — the demo fallback.
- **AC-6.3** 1-minute video exported and uploaded.
- **AC-6.4** At least AC-3.1, AC-3.2, and AC-3.4 pass live on the demo machine — these three are the pitch.

**Priority if time runs out:** AC-3.4 > AC-3.2 > AC-3.1 > AC-2.1 > AC-1.2 > everything else. The budget-refusal demo (AC-3.4) is the single strongest proof that this is reasoning, not autocomplete.

## 10. Non-goals (hackathon day)

- No built-in autorouting (routing is delegated to an external router, AC-24), no placement optimization
- No full s-expression round-trip library (parse for *reading* lists/nets only; *edits* are anchored text replaces)
- No auth, no hosting, no billing
- No Altium/Eagle formats
- No Windows support guarantees (macOS/Linux only today)
