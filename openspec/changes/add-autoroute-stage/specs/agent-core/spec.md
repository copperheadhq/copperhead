# agent-core delta spec

## ADDED Requirements

### Requirement: `auto_route` tool

The system SHALL provide a spec-gated `auto_route` tool, absent until edits unlock, that routes the configured board. It SHALL write the routed board only when the route adds no DRC finding and connects something or leaves nothing unrouted, recording the board as touched so `finish` requires a passing `run_drc`. Otherwise it SHALL write nothing and return the reason.

#### Scenario: Absent before unlock (AC-24.21)

- **WHEN** a run has not had a change approved
- **THEN** `auto_route` is not in the tool list

#### Scenario: Re-route after a move (AC-24.22)

- **WHEN** an unlocked run calls `auto_route` on a board with two unrouted connections (left by a part it moved, or never routed)
- **THEN** the board is written with those connections routed and every earlier byte kept, the board is among the touched files, and `finish` refuses until `run_drc` passes

#### Scenario: No progress writes nothing (AC-24.22a)

- **WHEN** `auto_route` runs and the router routes none of the remaining connections
- **THEN** the board's bytes are unchanged, and the result lists the connections still unrouted
- **WHEN** `auto_route` runs on a board with no unrouted connection
- **THEN** the router does not run, the board's bytes are unchanged, and the result says there is nothing to route

#### Scenario: Findings the board already had do not block it (AC-24.22b)

- **WHEN** `auto_route` runs on a board that already has DRC findings of its own, and the route adds none
- **THEN** the routed board is written, and the result says the earlier findings remain
- **WHEN** the route would add a finding of a type, beyond what the board had just before routing
- **THEN** the board's bytes are unchanged, and the result names the added finding

#### Scenario: An unfinished placement is not routed (AC-24.31)

- **WHEN** a run's edits have moved parts so that DRC reports findings the board did not have at the start of the run, and the run calls `auto_route`
- **THEN** the router does not run, the board's bytes are unchanged, and the result names the added findings and asks for the placement to be finished first

#### Scenario: Copper left behind by a move is routed again (AC-24.32)

- **WHEN** a run routes the board with `auto_route`, then moves a part so that tracks routed to it dangle or short, then calls `auto_route` again
- **THEN** the copper routed earlier in the run is removed, the board is routed again without it, the result has no dangling or shorting track, and copper the board had at the start of the run is kept

#### Scenario: Unavailable router writes nothing (AC-24.23)

- **WHEN** `auto_route` is called and no Java runtime is installed
- **THEN** the board's bytes are unchanged, and the result names the missing Java runtime and the install hint

### Requirement: A run can withhold `auto_route`

A caller SHALL be able to withhold `auto_route` from a run, with a reason. A withheld tool SHALL be absent from the tool list whatever the edit lock, a call to it SHALL run nothing and return that reason, and the workflow prompt SHALL neither list it among the tools that unlock nor say to call it. `create` withholds it from layout-draft (AC-24.33).

#### Scenario: Withheld from a run (AC-24.33)

- **WHEN** a run is started with `auto_route` withheld, and its change validates
- **THEN** the other edit tools appear and `auto_route` does not, the workflow prompt does not say to call it, and a call to it returns the withheld reason without running the router or changing the board

### Requirement: Routing rollback

A run that wrote the board through `auto_route` or the layout-draft route step and then fails SHALL leave the board byte-identical to the board it started with, copper and fills included.

#### Scenario: A failed run removes its routing (AC-24.24)

- **WHEN** a run routes the board with `auto_route` and then exhausts its repair cycles
- **THEN** the board is byte-identical to the board the run started with

### Requirement: Router runs are recorded

Every router run in an agent run, a pipeline stage or `copperhead route` SHALL be recorded in that run's transcript, and in its summary when the run writes one, with the router version, threads, pass limit, the DSN and SES hashes, the unrouted count before and after, and the outcome (routed, partial, failed, unavailable).

#### Scenario: Metadata names the route (AC-24.25)

- **WHEN** the layout-draft stage routes a board
- **THEN** the stage run's metadata holds one router record with version, threads, passes, both hashes, the unrouted counts and the outcome
