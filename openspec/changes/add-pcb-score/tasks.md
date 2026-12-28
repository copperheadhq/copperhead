# Tasks: add-pcb-score

## 1. Core PCB analyzer and scorer (`src/kicad/pcb-score.ts`)

- [ ] 1.1 Add an opt-in `allowMissingOutline?: boolean` option (default `false`) to `importKicadBoard` in `src/pcb-ir/import-kicad.ts`, and build a board geometry adapter in `src/kicad/pcb-score.ts` joining optional schematic `pinNets`, `BOM.md`, and `.copperhead/constraints.json`
- [ ] 1.2 Implement `decoupling-distance` check (capacitor-to-IC power-pin distance and via transitions per rail)
- [ ] 1.3 Implement `ampacity-neckdown` check (power-net routed graph walk comparing segment widths against net nominal width and existing `kind: "track-width"` constraints in mm, plus single-via bottlenecks)
- [ ] 1.4 Implement `diff-pair-skew` check (matched `*_P`/`*_N`, `DP`/`DM`, `TX+`/`TX-` routed length delta and via symmetry)
- [ ] 1.5 Implement `placement-hygiene` checks (connector distance to `Edge.Cuts`, crystal proximity to MCU pins) and clean `skipped` reporting on unrouted, outline-less, or repo-less boards
- [ ] 1.6 Implement weighted 0–100 composite, error-finding ceiling (`cap`), config threshold overrides (`pcbScore`), and `formatPcbScore` text formatter

## 2. CLI, `check`, and capability tool wiring

- [ ] 2.1 Add `copperhead score pcb [--file <path>] [--json]` subcommand to `scoreGroup` in `src/cli.ts`
- [ ] 2.2 Register read-only `score_pcb` diagnostic tool in `src/capabilities/handlers.ts` and `src/capabilities/index.ts` (passes `capability-conformance.test.ts`)
- [ ] 2.3 Wire optional advisory `pcbScore` output into `src/commands/check.ts` without changing `check` exit codes or invoking `kicad-cli`
- [ ] 2.4 Update Stage 5 (`layout-draft`) prompt in `src/commands/create.ts` so `score_pcb` informs `## Draft quality`

## 3. Fixtures and offline verification

- [ ] 3.1 Add synthetic/fixture `.kicad_pcb` variants in `test/fixtures/` or inline test builders for clean board, distant decoupling cap, narrow power neck-down, skewed diff pair, outline-less WIP board, and edge-distant connector
- [ ] 3.2 Add deterministic offline tests in `test/pcb-score.test.ts` covering reproducibility, `score_pcb` conformance, `--file` standalone CLI parity, zero-LLM/network guard, and advisory `check --json` exit code `0`
- [ ] 3.3 Run `npm run typecheck`, `npm test` (scoped + full suite), `npm run build`, and `npm run lint:md`

## 4. Docs and OpenSpec sync

- [ ] 4.1 Document `copperhead score pcb` metrics and configuration in `docs/src/content/docs/reference/cli.md` and `docs/src/content/docs/reference/configuration.md`
- [ ] 4.2 Merge `score pcb` (§3) and `AC-25` into `openspec/specs/SPEC.md` when archiving (`openspec validate add-pcb-score`)
