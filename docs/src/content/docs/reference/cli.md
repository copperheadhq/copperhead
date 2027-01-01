---
title: CLI reference
description: Every copperhead command, flag, and exit code.
sidebar:
  order: 1
---

```text
copperhead [global options] [<command>]
```

With no subcommand, `copperhead` starts the interactive agent shell. Every command probes `kicad-cli` before doing anything and exits 1 if it cannot be found. Resolution order: `COPPERHEAD_KICAD_CLI` when set, then `kicad-cli` on your `PATH`, then the macOS KiCad.app bundle locations. Setting `COPPERHEAD_KICAD_CLI` to a path that does not exist is an error naming that path, not a silent fall back to `PATH`. A `.env` in the working directory is loaded before any command resolves a model or a provider; a real environment variable always beats the file.

## Commands at a glance

| Command | Flow | LLM? | What it does |
| --- | --- | --- | --- |
| `repl` (default) | [Edit an existing board](/workflows/edit-existing-board/) | Yes | Interactive agent shell; each prompt is one `do`-equivalent run. |
| `demo` | [Simple demo](/getting-started/demo/) | Tour no / pipeline yes | Tour of what copperhead does, or run the USB-C breakout create pipeline. |
| `init` | Setup | No | Scaffolds `docs/` from an existing schematic. |
| `check` (`verify`) | Either | No | ERC, DRC, drift, constraints, spec validation. CI-safe. |
| `route` | Either | No | Routes the board's unrouted connections with the configured autorouter. |
| `explain` | Either | No | Look up a refdes, net, or pin in the schematic and docs. |
| `do` | [Edit an existing board](/workflows/edit-existing-board/) | Yes | One change: propose, edit, verify, propagate, commit. |
| `create` | [Design from a brief](/workflows/create-from-brief/) | Yes | Full pipeline from a markdown brief to an output package. |
| `sync` | Either | Verify phase no, resolve phase yes | Reconciles docs, files, and constraints. |
| `draft` | [Design from a brief](/workflows/create-from-brief/) | No | Deterministically draws the schematic from `schematic.intent.json`. |
| `score` | Either | No | Quantitative legibility score for the schematic (0-100, advisory). |
| `export bom` | Either | No | Supplier order file (JLCPCB, DigiKey, Mouser) from the parts manifest or BOM.md. |
| `parts` | Either | No | `import`, `check` and `render` the structured parts manifest `docs/parts.intent.json`, or print its `schema`. |
| `pcb diff` | Either | No | What a layout candidate or later layout input changes on a board, one line per part. |
| `pcb textconv` | Either | No | Prints a board one fact per line, so `git diff` shows layout changes readably. |

## Global options

| Option | Description |
| --- | --- |
| `--repo <path>` | Target repository. Defaults to the current directory. |
| `--json` | Machine-readable output on stdout. |
| `-V, --version` | Print the version. |

Global options go before the subcommand: `copperhead --json check`.

## `copperhead` / `copperhead repl`

Interactive agent shell (default when no command is given). On a TTY it takes over the full window (alternate screen, restored on exit): banner on top, input pinned at the bottom, each line runs the same gated loop as `copperhead do`, then returns to the prompt. Ctrl+C twice exits; PgUp/PgDn scroll the session history; Esc dismisses the slash menu; a pasted multi-line request arrives as one request instead of submitting at its first newline. Every session mirrors its log to `.copperhead/runs/repl-<timestamp>.log` (ANSI stripped, secrets redacted with the same write-time redactor as the run transcripts).

```bash
copperhead
copperhead "add reverse-polarity protection on VIN"   # seed request, then stay in the shell
copperhead repl --model claude-code
```

| Option | Description |
| --- | --- |
| `--model <model>` | Model / provider selection (same as `do`). When no model is configured anywhere (flag, `COPPERHEAD_MODEL`, config, `.env` API keys), the shell offers an interactive picker instead of refusing to start. |
| `--max-turns <n>` | Turn budget per request. |
| `--allow-dirty` | Permit a dirty working tree, same meaning and same default (off) as on `do`. |
| `--interactive` | Pause for approval after each proposal validates. |

Slash commands inside the shell: `/help`, `/demo`, `/examples`, `/status`, `/check`, `/parts`, `/nets`, `/explain`, `/bom`, `/sync`, `/drift`, `/constraints`, `/openspec`, `/config`, `/git`, `/runs`, `/last`, `/model`, `/version`, `/clear`, `/quit` (`/exit`, `/q`). Type `/` to see live filtered suggestions immediately; ↑/↓ + Enter picks one, Tab completes. `/model` opens an arrow-key picker and switches the session model in place. Requires a TTY (or a seed request for a one-shot non-TTY run). `--json` is refused; use `copperhead do … --json` instead.

## `copperhead demo`

Tour of what the agent does, or an end-to-end create pipeline against the packaged USB-C power breakout brief (same as `npm run demo:simple`).

```bash
copperhead demo --tour                 # overview only (no LLM)
copperhead demo --model cursor         # scaffold + create pipeline
copperhead demo --dir /tmp/my-demo     # custom demo repo path
```

| Option | Description |
| --- | --- |
| `--tour` | Print the overview and exit. Honours the global `--json`, which emits `{ "tour": [...lines] }`. |
| `--model <model>` | Model for the create pipeline. |
| `--interactive` | Re-enable human gates during create. |
| `--dir <path>` | Demo repo directory. Default `demo-runs/usb-c-breakout` (or `COPPERHEAD_DEMO_DIR`). |

## `copperhead init`

Scaffolds design docs from an existing schematic. Idempotent.

```bash
copperhead init [--path <dir>] [--force] [--no-hooks]
```

| Option | Description |
| --- | --- |
| `--path <dir>` | Where to look for KiCad files. Default `.`. |
| `--force` | Overwrite generated docs that have been hand-edited. |
| `--no-hooks` | Skip installing the git pre-commit hook. |

Reports each file as `created`, `unchanged`, or `REFUSED`. Exits 1 if anything was refused, 0 otherwise.

The pre-commit hook runs `copperhead check` from the PATH, or the copperhead that ran `init` when the PATH has none. Re-running `init` points a hook it wrote at the copperhead running it; a hook you have edited, or one `init` did not write, is left as it is.

## `copperhead do`

The core loop: propose, edit, verify, propagate, commit.

```bash
copperhead do "<change request>" [options]
```

| Option | Description |
| --- | --- |
| `--model <model>` | `codex`, `cursor`, `gpt-5`, `claude`, `claude-code`, or a provider-specific model id. Saved-login providers: `codex` (Codex CLI), `cursor` (Cursor Agent CLI), `claude-code` (Claude Code). |
| `--max-turns <n>` | Turn budget for this run. Overrides `maxTurns` from config. |
| `--allow-dirty` | Permit a dirty working tree. The snapshot keeps tracked changes as a `git stash create` object and untracked files as a tree object, so a rollback restores both. |
| `--dry-run` | Propose the diff and write nothing. |
| `--interactive` | Pause for approval once the proposal validates. |

Exits 1 if the run ends in failure, 0 otherwise.

## `copperhead check`

Alias: `copperhead verify`.

```bash
copperhead check
```

Runs ERC, DRC, doc-drift detection, constraint checks, and OpenSpec validation. Makes **no LLM calls and no network requests**, which is a contract, not a tendency: this is what makes it safe to run in CI and in a pre-commit hook.

ERC and DRC are skipped when no schematic or board is configured. If the configured board file is missing, `check` names the path and exits 1.

`check` also reports copper pour fills, without ever writing the board. It names each pour that has an outline but no fill data and is not marked filled (KiCad marks a pour it filled to nothing as filled). When DRC fails, it refills a scratch copy of the board with KiCad's own filler and, if that clears some of the findings, says the pour fills are stale and how many findings they cause. Refill them in KiCad (press B) and save. A board whose pours were filled by another KiCad version is not flagged unless a refill clears a finding. Neither finding changes the exit code, which DRC already decides.

| Exit code | Meaning |
| --- | --- |
| `0` | Everything agrees. |
| `1` | At least one check failed, the configured board file is missing, or `kicad-cli` is missing. |

With `--json`, prints a result object with `ok` plus per-check detail for `erc`, `drc`, `drift`, `openspec`, `constraints`, and `legibility` (findings, counts, skipped and disabled families, and the advisory `score`). Legibility findings never affect the exit code. The `drc` object carries a `fills` object: `stale`, `staleAccountsFor`, `staleZones`, `unfilled`, and `notChecked` when the fills could not be checked: a kicad-cli without zone refill, a board that stores teardrops as zones, a refresh that failed, or, with `unfilled` left empty, a board copperhead could not read.

The `boardMissing` field holds the configured PCB path when the file is missing and is `null` otherwise. When DRC is skipped, `drc` is `null`.

## `copperhead route`

```bash
copperhead route            # route on a scratch copy and report; the board is not touched
copperhead route --write    # also write the route, when it connects something and adds no DRC finding
```

Routes the board's unrouted connections with the configured autorouter (Freerouting): exports the board through KiCad's own `pcbnew`, runs the router as a separate program on a scratch copy, and splices only the new tracks, arcs and vias into the board, keeping every other byte. Power nets still in the Default net class are routed wider, at the widest of the board's predefined track widths that fits their smallest pad, up to 1 mm. A net in a class of its own keeps that class's width. It stitches ground pours that fill two or more layers with a grid of vias (`router.groundVias`). Before reporting it refills the pours, adds stitching vias where the route starved a thermal pad or split a pour, drops routed copper that connects nothing, and runs DRC. Makes **no LLM calls and no network requests**. Setup is in [Board routing](https://github.com/copperheadhq/copperhead#board-routing-optional); what it does on real boards is in the [routing survey](/reference/routing-survey/).

Each run writes a transcript under `.copperhead/runs/<ts>/`, with the routed board beside it as `routed.kicad_pcb` whether or not it was written.

"Adds no DRC finding" is judged finding by finding against the board before routing: a finding the board already had does not block the route, and a new one is not excused by an old one of the same type going away. The route is not run while `.copperhead/constraints.json` or the board's `.kicad_pro` will not parse, or while a recorded track-width or clearance budget is not met by the net class it applies to (`outcome: blocked`). `--write` writes a route that adds no DRC finding and either connects something or leaves nothing unrouted: a board whose pours only connect it once refilled is written refilled, and a board already routed is left as it was. It does not write over a board that was saved while it was being routed; route it again. A repair after the route (dropping unconnected copper, stitching, the second pass round starved pads, ground vias) that fails is dropped, and the route before it is kept, with a warning. With `--write` it also runs ERC on the configured schematic and reports it beside the route; since routing does not change the schematic, its findings are a warning and do not block the write.

| Exit code | Meaning |
| --- | --- |
| `0` | Every connection is routed and the route added no DRC finding. |
| `1` | Routing left connections open, added a DRC finding, or failed. |
| `2` | No router can run here (no Java, no Freerouting jar, or no KiCad `pcbnew`). |

With `--json`, prints `outcome` (`routed`, `partial`, `failed`, `blocked` or `unavailable`), `written`, `unroutedBefore`, `unroutedAfter`, `unroutedConnections`, `added` (segments, arcs, vias), `introduced` (DRC finding types the route added), `stitched`, `tidied`, `groundVias` and `islandVias` (vias the route added to stitch ground pours and join pieces of pour that touched nothing), `islandsLeft`, `widened` (power nets routed wider than their net class, net to width in mm), `powerAtMinimum` (power nets a narrow pad kept at their class's width), `widthsDropped` (power nets left at their class's width because the route with them wider added DRC findings), `erc` (with `--write`: the schematic's ERC result, `null` when no schematic is configured), the `router` identity (engine, version, threads, passes, DSN and session hashes), and `wallClockMs`.

## `copperhead explain`

```bash
copperhead explain U1
copperhead explain GND
copperhead explain U1.GPIO14
copperhead --json explain R2.1
```

Looks up a refdes, net, or pin in the schematic and the design docs. A refdes prints value, footprint, library id, sheet, and every pin with its net. A net prints the pins attached to it. A pin (`U1.GPIO14` or `R2.1`) prints the connected net. Unique pin names (`GPIO14`) resolve without a refdes. Matching BOM.md / PINOUT.md rows and other doc mentions are included when those files exist.

Makes **no LLM calls and no network requests**. Does not require `kicad-cli` (it reads the schematic the same way `init` does).

| Exit code | Meaning |
| --- | --- |
| `0` | The query resolved. |
| `1` | Unknown query, missing schematic, or a read error. Nearby names are suggested when they exist. |

With `--json`, prints `{ ok: true, hit }` or `{ ok: false, error, suggestions }`. `hit.kind` is `part`, `net`, or `pin`.

## `copperhead draft schematic`

```bash
copperhead draft schematic
copperhead draft schematic --intent hardware/schematic.intent.json
```

Regenerates the configured schematic deterministically from the netlist-intent IR. The verb takes the artifact as a noun (`draft pcb` is reserved for layout drafting), so `draft` alone never has to guess what it applies to: parts, nets, groups, and no-connects in; placement, wires, labels, power symbols, and captioned group boxes out. Same intent, same bytes, every run. Makes no LLM calls and no network requests. See [How schematics are drafted](/reference/schematic-drafting/).

| Exit code | Meaning |
| --- | --- |
| `0` | Drafted and written (also writes the vendored `sym-lib-cache/`, `sym-lib-table`, and a minimal `.kicad_pro` when absent). |
| `1` | Intent validation failed; the numbered findings are printed and the previous schematic is untouched. |

## `copperhead export bom`

```bash
copperhead export bom --supplier jlcpcb
copperhead export bom --supplier digikey --boards 25 --spares 15
copperhead export bom --supplier mouser --allow-incomplete
```

Writes `outputs/<supplier>-bom.csv` in the supplier's upload format. Deterministic, LLM-free, network-free. Parts come from `docs/parts.intent.json` when it exists (BOM.md must be its render), otherwise from `docs/BOM.md` with a note suggesting `parts import`. It refuses while BOM.md drifts.

With a version 2 manifest the export also checks part data: wrong data (an unreadable rating, a malformed LCSC number, a category that does not fit the refdes, an unknown key, one MPN on two components) always refuses; a missing required field (a component, its manufacturer, a supplier part number, an alternate or `singleSource`, each spec the category requires) refuses unless `--allow-incomplete` is given, which exports with one `INCOMPLETE` warning per gap. `--json` adds the structured part records.

| Option | Meaning |
| --- | --- |
| `--supplier <jlcpcb\|digikey\|mouser>` | Required. The format to write. |
| `--boards <n>` / `--spares <percent>` | Order quantity (default 1 board, 10% spares; passives get at least 2 spare). |
| `--include-unverified` | Include rows still flagged `UNVERIFIED` (never rows with no part number). |
| `--allow-incomplete` | Export a version 2 manifest with missing required fields, warning for each. Never skips errors. |

| Exit code | Meaning |
| --- | --- |
| `0` | Written. |
| `1` | Nothing to export, drift, an invalid manifest, part-data errors, or missing required fields without `--allow-incomplete`. |

## `copperhead parts`

```bash
copperhead parts import [--dry-run] [--force]
copperhead parts check
copperhead parts render
copperhead parts schema
```

LLM-free and network-free. For the full workflow, see [Working with parts](/parts/workflows/).

- `import` converts `docs/BOM.md`, or a version 1 manifest, into a version 2 `docs/parts.intent.json` and re-renders BOM.md. It reads ratings only where the reading is unambiguous and lists what it left for you; it splits grouped refdes rows, so DigiKey and Mouser orders now count every part in them (a `BOM.md` export counts `C5-C8` as one part); otherwise it checks, before writing, that every supplier export orders exactly what it did before. Rows with one MPN become one component. A `TP` row with no MPN, LCSC, DigiKey or Mouser number becomes a `noPart` pad. It stops and writes nothing on an unreadable or repeated refdes, or when rows with one MPN disagree on the maker, LCSC number or value, refuses to replace a version 2 or unreadable manifest without `--force`, and keeps the files it replaces under `.copperhead/backups/<time>/`. `--dry-run` prints the manifest and writes nothing.
- `check` lists shape findings, part-data errors and missing required fields. Exit `0` when there are none, `1` otherwise.
- `render` rewrites BOM.md from the manifest (backing up a hand-edited one) and leaves an up-to-date BOM.md alone.
- `schema` prints the JSON Schema of a version 2 manifest. It needs no project; see [The parts manifest](/reference/parts-manifest/#checking-it-in-your-editor).

`copperhead check` also compares a version 2 manifest with the schematic: which parts are fitted and in the BOM, the symbol's MPN, manufacturer and LCSC fields, symbol pins against footprint pads, a stated pin map, and a stated case size. A difference is drift, and `export bom` refuses until it is settled.

## `copperhead pcb diff`

```bash
copperhead pcb diff HEAD:hardware/board.kicad_pcb hardware/board.kicad_pcb
copperhead pcb diff old.kicad_pcb new.kicad_pcb --json
copperhead pcb diff layout-input.json candidate.json --blocks runs/blocks/
```

Shows what the after side changes relative to the before side, as the placement diff of [RFC 11](https://github.com/copperheadhq/copperhead-rfcs) Section 6.11.

- **Each side** is a `.kicad_pcb` file, a board at a git revision written `<rev>:<path>`, or a layout input.
- **The after side** may instead be a candidate produced against the before side. A candidate's block layouts are read from `--blocks`, or else from the candidate's own directory.
- **Boards are imported first** into layout inputs, with identifiers derived from each part's schematic symbol path, or from its KiCad identifier for a part placed only on the board, so renumbering a part doesn't make it look removed and added. Both sides derive identifiers under one project, the first board's file name unless `--project` names another.
- **Anything the import can't represent faithfully** is listed in the layout input's `lossy` field and printed on standard error as `note:` lines, so `--json` output stays a single placement diff record.

It prints one line per changed part:

- `+` means placed or added, `-` means unplaced or removed, and `~` means any other change.
- `!` marks a change that needs approval, such as moving a part a person or the importer placed. `x` marks a change that is refused, such as moving a locked part.
- Changed constraint results, findings, and added or removed copper follow the part lines.

```text
diff 14fd4352 -> candidate b9974acb: 4 changed, 1 needs approval
! ~ R1 1k          moved 5.09902 mm (25, 6) -> (20, 7)   packed
  + C1 1uF         placed (13.7, 11.4) 270   CKT-963fa1bea581
```

With `--json`, it prints the placement diff record itself.

It makes **no LLM calls and no network requests**, doesn't run `kicad-cli`, and writes nothing.

## `copperhead pcb textconv`

```bash
copperhead pcb textconv hardware/board.kicad_pcb
```

Prints a board one fact per line, with fields in a fixed order:

- the outline, including the true extent of any arcs and circles, and the copper layers
- one line per footprint: position, rotation, side, and lock
- one line per net's routed copper, with a digest of its geometry, widths, and drills
- one line per zone

Moving one footprint changes one line, and reordering the file changes none. A changed trace width or a moved via still changes its net's line. Use it as git's diff driver:

```bash
echo '*.kicad_pcb diff=copperhead-pcb' >> .gitattributes
git config diff.copperhead-pcb.textconv "copperhead pcb textconv"
git diff hardware/board.kicad_pcb
```

It makes **no LLM calls and no network requests**, doesn't run `kicad-cli`, and writes nothing.

## `copperhead score schematic`

```bash
copperhead score schematic
copperhead score schematic --file path/to/any.kicad_sch
```

`--file <path>` scores any `.kicad_sch` instead of the configured schematic, without a repo. The report carries two composites: the gated one, capped by error-severity legibility findings, and the convention-free wiring-style one, which is never capped.

Prints the quantitative legibility score: a 0-100 composite with the per-metric breakdown (crossings, bends, wire length, alignment, spacing uniformity, symmetry, balance, and more). Error-severity legibility findings cap the composite. Advisory by design: the exit code never depends on the score. Makes no LLM calls and no network requests.

## `copperhead doctor`

```bash
copperhead doctor [--model <model>]
```

Environment preflight: checks whether this machine can actually run a copperhead command, **before** you start one. Unlike `check`, it looks at the model provider, the one thing `check` cannot, since `check` is contractually LLM-free. Makes **no LLM calls and no network requests**; the credential check is presence-only (it verifies a required API key is set, not that it authenticates). If a compat endpoint or key is actually wrong, the real run surfaces that directly.

Checks, in order:

- **node** — at least the version copperhead requires.
- **kicad-cli** — present on PATH (a missing binary is reported, not thrown).
- **git** — present on PATH (copperhead snapshots and commits its work).
- **provider** — resolves the model the same way a run does (`--model` > `COPPERHEAD_MODEL` > config > available key) and checks its credential. Saved-login providers (`codex`, `cursor`, `claude-code`) need no key and report `info`. For `compat:<id>` it checks the variable named by `apiKeyEnv`; a local endpoint needs no key.
- **privacy** — `compat` only. `[warn]` when the endpoint's host is documented as training on submitted prompts; `[info]` naming the host when a remote endpoint has no known policy on record. Neither ever fails the check. A true loopback endpoint (`localhost`/`127.0.0.1`/`::1`) skips this line entirely; a `.local`/LAN host does not, since that traffic still leaves the machine.
- **project** — informational: whether `.copperhead/config.json` exists and what it wires. Never blocks.

| Option | Description |
| --- | --- |
| `--model <model>` | Check the credential for this model instead of the resolved default. |

| Exit code | Meaning |
| --- | --- |
| `0` | Ready — no critical check failed. `[warn]` and `[info]` do not block. |
| `1` | Not ready — a `[FAIL]` item needs fixing. |

With `--json`, prints `{ ok, checks: [{ name, status, detail, hint? }] }`.

## `copperhead sync`

Verifies the whole design state and resolves drift. Two phases: a deterministic verify phase, then an LLM resolve phase.

```bash
copperhead sync [--model <model>] [--dry-run]
```

| Option | Description |
| --- | --- |
| `--model <model>` | Model for the resolve phase. |
| `--dry-run` | Print the inconsistency report and write nothing. |

| Exit code | Meaning |
| --- | --- |
| `0` | Clean, or drift resolved successfully. |
| `1` | The resolve phase failed. |
| `2` | Requirement violations found. |

Exit code 2 is the important one. A requirement violation means the as-built design contradicts a stated requirement, and copperhead will **never** auto-resolve that: the fix is an engineering decision. Drift, where the docs disagree with the files, is resolvable and gets resolved.

## `copperhead create`

The full pipeline from a product brief to the output package.

```bash
copperhead create --brief brief.md [--model <model>] [--interactive]
```

| Option | Description |
| --- | --- |
| `--brief <file>` | **Required.** The product brief, in markdown. |
| `--model <model>` | `codex`, `cursor`, `gpt-5`, `claude`, or `claude-code` (saved-login; no model API key for those three). |
| `--interactive` | Re-enable the human gates: spec approval, and a pause before export. |

Exits 1 if any stage fails to complete, 0 when the pipeline finishes.

### Pipeline stages

Each stage is a full `do` loop with its own prompt and gate. Stage completion is inferred from repo state, so the pipeline is resumable: rerun the same command after a failure and it skips what is done and resumes at the first incomplete stage.

| # | Stage | Produces |
| --- | --- | --- |
| 1 | `spec` | `docs/SPEC.md`, plus every budget recorded as a constraint |
| 2 | `architecture` | `docs/SUBSYSTEMS.md` |
| 3 | `parts` | `docs/BOM.md`, MPNs flagged `UNVERIFIED` |
| 4 | `schematic` | The `.kicad_sch`, ERC clean after each sheet |
| 5 | `layout` | Draft placement and critical routing, DRC clean, plus a `## Draft quality` section in `LAYOUT.md` |
| 6 | `outputs` | `outputs/`: gerbers, drill, DXF, STEP, SVG, `BOM.csv` |
| 7 | `firmware` | `firmware/` scaffold, `pins.h` generated from `PINOUT.md`; on a board with nothing programmable, a `firmware/README.md` that opens `# No firmware` and says why |
| 8 | `devplan` | `docs/DEVPLAN.md` |

Stages build on each other's uncommitted state, so `create` runs them as if `--allow-dirty` were set.

## Repo scripts

These are npm scripts in a copperhead checkout, not installed CLI commands.

| Script | What it does |
| --- | --- |
| `npm run demo:simple` | Runs the create pipeline against `examples/simple/usb-c-breakout.md` in `demo-runs/usb-c-breakout/`. See [Simple demo](/getting-started/demo/). |
| `npm run docs:dev` | Serves this documentation locally. |
| `npm run docs:build` | Builds the documentation site. |
| `npm test` | Runs the vitest suite. LLM-touching tests skip unless their provider is explicitly configured. |
| `npm run typecheck` | Type-checks without emitting. |
| `npm run build` | Compiles to `dist/`. |

Pass `create` flags through after `--`, for example `npm run demo:simple -- --model claude`. Override the target directory with `COPPERHEAD_DEMO_DIR`.
