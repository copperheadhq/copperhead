# cost-target: Delta Spec

## ADDED Requirements

### Requirement: The budget is asked for once, before stage 1

`copperhead create` SHALL resolve an optional parts cost target per board and a board count before stage 1, from the first of: `--no-budget`, `--budget`, the stored `costTarget`, a question in a terminal. It SHALL NOT prompt when stdin or stdout is not a terminal, and SHALL remember a skip.

#### Scenario: Attended first run

- **GIVEN** a terminal, no stored target and no budget flag
- **WHEN** the user runs `copperhead create --brief brief.md` and answers `12`, `50` and `y`
- **THEN** `costTarget` holds `perBoard` `"12"` in USD for 50 boards with web prices on, before the first model call

#### Scenario: Web prices are the user's choice

- **WHEN** the web question is asked
- **THEN** it names the provider that will receive the part numbers, and a `n` means no part number is sent for pricing

#### Scenario: The user skips

- **WHEN** the user presses Enter at the first question
- **THEN** the run continues with no target, and a resumed run does not ask again

#### Scenario: No terminal

- **WHEN** `create` runs in CI with no budget flag and no stored target
- **THEN** it does not wait for input, and prints one line naming `--budget`

#### Scenario: The brief mentions a price

- **GIVEN** a brief that says "under $15"
- **WHEN** the question is asked
- **THEN** it quotes that text as a suggestion, and no target is set unless the user answers

#### Scenario: A rollback does not lose the answer

- **GIVEN** a target answered in this run and not yet committed
- **WHEN** stage 1 fails and its rollback removes the config file
- **THEN** the retry has the same target and the user is not asked again

#### Scenario: A flag on a resumed run

- **GIVEN** a stored target of $12.00
- **WHEN** the user resumes with `--budget 15`
- **THEN** the target becomes $15.00 and the change is logged

### Requirement: The target is soft

The cost target SHALL be stored apart from `budgets` and the constraint registry, and SHALL reach the agent only in a prompt section that ranks cost below safety, ratings, requirements and verified identity. No gate SHALL read it, and no run SHALL be refused, failed or rolled back because of cost.

#### Scenario: Cost and a rating disagree

- **GIVEN** a target that only a 16 V capacitor would meet, on a rail that requires 25 V
- **WHEN** parts are selected
- **THEN** the 25 V part is chosen and the run completes with the overrun reported

#### Scenario: A price in the brief is not a constraint

- **WHEN** the agent calls `record_constraint` with the key `unit_cost_usd` during `create`
- **THEN** the call is refused and names `costTarget`, and no registry entry is written

#### Scenario: The agent tries to refuse over cost

- **WHEN** the agent calls `finish` with outcome `refuse` and its only blocker is the cost target
- **THEN** the call is rejected, and the agent is told to complete the work and report what drives the cost

#### Scenario: No target

- **GIVEN** a project with no `costTarget`, or a skipped one
- **WHEN** any stage runs
- **THEN** its prompt and tool list are byte-identical to those without this feature

#### Scenario: Hard budgets are untouched

- **GIVEN** `budgets.sleep_current_uA` of 25 and a cost target
- **WHEN** a request would break the sleep-current budget
- **THEN** the agent refuses as before, citing that budget

### Requirement: The cost check runs while parts can still change

After part selection completes and before the schematic is scaffolded, `create` SHALL compare the typical total with the target and report `no-target`, `within`, `likely`, `near`, `over` or `unknown`. Only a complete estimate SHALL report `within`, `likely` or `near`. An incomplete one SHALL report `over` when its priced lines alone exceed the target plus the tolerance.

#### Scenario: The range spans the target

- **GIVEN** a complete estimate of $230.00 low, $245.00 typical and $270.00 high, and a build target of $250.00
- **WHEN** the check runs
- **THEN** the result is `likely`, and the report shows all three amounts

#### Scenario: One seller is not enough for certainty

- **GIVEN** a complete estimate below the target in which one line has a single seller
- **WHEN** the check runs
- **THEN** the result is `likely`, not `within`

#### Scenario: Slightly above the target

- **GIVEN** a complete estimate whose typical total is 5% above the target, and a tolerance of 10%
- **WHEN** the check runs
- **THEN** the result is `near`, no revision runs, and the report states the difference

#### Scenario: A missing price cannot prove the target is met

- **GIVEN** priced lines with a typical total of $174.00, one unpriced connector and a build target of $250.00
- **WHEN** the check runs
- **THEN** the result is `unknown` and names the connector

#### Scenario: Price lookup fails

- **WHEN** no seller can be reached
- **THEN** the affected lines are unpriced with the reason, and `create` goes on to the schematic stage

### Requirement: One bounded cost revision

When the result is `over`, `create` SHALL run at most `maxRevisions` (default 1) cost revisions of the parts manifest, each accepted or rejected by code. A rejected revision SHALL leave the committed manifest unchanged. `create` SHALL continue to the schematic stage whether or not the target was met, unless the user chooses to stop when asked.

#### Scenario: A cheaper equivalent is accepted

- **GIVEN** an `over` result and a connector whose replacement is no worse in every stated spec
- **WHEN** the revised manifest validates and its typical total, from the same set of offers, is lower
- **THEN** it is committed, and DECISIONS.md names both parts and the reason

#### Scenario: A lower rating is rejected

- **GIVEN** a baseline connector rated 5 A
- **WHEN** the revision proposes one rated 3 A
- **THEN** `finish` refuses and names the current rating, and the baseline stays if nothing better is found

#### Scenario: An IC that is not a listed alternate

- **WHEN** the revision replaces U1 with an IC the baseline manifest does not list as its alternate
- **THEN** `finish` refuses, and the idea can appear only as a suggestion in the report

#### Scenario: The user declines a swap

- **GIVEN** `create --interactive` and a revision that passes every rule
- **WHEN** the user declines it
- **THEN** the baseline manifest stays and the run continues to the schematic

#### Scenario: Still over

- **GIVEN** a revision that could not reach the target
- **WHEN** there is no terminal
- **THEN** the run continues to the schematic, and the report says how far over it is and which lines cost the most

#### Scenario: Resume after a revision

- **GIVEN** a run stopped after its revision, with the manifest and target unchanged
- **WHEN** it is resumed on the same machine
- **THEN** no second revision runs
