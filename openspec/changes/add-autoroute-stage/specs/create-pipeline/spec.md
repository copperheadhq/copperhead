# create-pipeline delta spec

## ADDED Requirements

### Requirement: Layout-draft routes after placement

When an agent attempt of the layout-draft stage finishes with a passing DRC, the pipeline SHALL run the board router once on the placed board before checking the stage's completion. A routed board that passes DRC SHALL replace the placed board as the attempt's result. Routing SHALL never start before the attempt's placement has passed DRC.

#### Scenario: Placement then routing (AC-24.10)

- **WHEN** the agent finishes placement with a clean DRC and the router is available
- **THEN** the pipeline routes the board, the board holds the new tracks, and DRC runs on the routed board

#### Scenario: Routing never runs on a failing placement (AC-24.11)

- **WHEN** the agent's attempt ends with DRC failing
- **THEN** the router does not run, and the attempt is handled as a failed attempt today

### Requirement: The pipeline's route is layout-draft's only router run

The layout-draft agent's tool list SHALL NOT contain `auto_route`, before or after its edits unlock, and its prompts SHALL NOT tell it to call `auto_route`. The pipeline's route after `finish` SHALL be the stage's only router run.

#### Scenario: The layout-draft agent has no router of its own (AC-24.33)

- **WHEN** a layout-draft attempt's change validates and its edit tools unlock
- **THEN** `move_footprint` and the other edit tools are in its tool list and `auto_route` is not, its prompts never tell it to call `auto_route`, and a call it makes to `auto_route` anyway runs nothing, leaves the board unchanged, and answers why: the pipeline routes the board after `finish`, or, where no router can run, the board stays unrouted for this draft

### Requirement: Routed completion when a router is available

When the router is available, the layout-draft stage SHALL complete when every condition of the strict layout-draft completion holds and the route adds no DRC finding: fully routed, or partially routed with the `## Draft quality` section stating the unrouted count and naming each connection left. When routing fails, makes no progress, or adds a DRC finding, the pipeline SHALL keep the pre-route board and give the next attempt the router's report: which nets are left, and why.

#### Scenario: Fully routed board completes (AC-24.12)

- **WHEN** the router leaves no unrouted connection and DRC passes
- **THEN** the stage is complete, and Draft quality states that the board was autorouted and names the router version

#### Scenario: Clean partial route completes, labelled (AC-24.13)

- **WHEN** the router leaves three connections unrouted and its route adds no DRC finding
- **THEN** the routed board is written and committed, Draft quality states that three connections are unrouted and names each, and the stage is complete

#### Scenario: A route that adds a finding goes back to the agent (AC-24.13)

- **WHEN** the route adds a DRC finding, or connects nothing while connections are left unrouted
- **THEN** the board is byte-identical to the pre-route board, the stage is not complete, and the next attempt's prompt names the finding or the connections left

#### Scenario: Exhausted attempts keep the verified board (AC-24.14)

- **WHEN** every attempt's route adds a finding or makes no progress and the stage's retries run out
- **THEN** the board is the last verified board, as for any stage that does not complete

#### Scenario: A CHANGELOG entry that cannot be written blocks the commit (AC-24.13)

- **WHEN** the routing commit's CHANGELOG entry cannot be written
- **THEN** nothing is committed, the placed board and LAYOUT.md are restored, and the attempt fails naming the CHANGELOG

### Requirement: Labelled ratsnest when no router is available

When the router is unavailable, the layout-draft stage SHALL complete under the strict layout-draft completion alone, with unrouted connections allowed as before. The `## Draft quality` section SHALL then say that the router was unavailable, give the reason and the install hint, and state the unrouted count. A section that omits this SHALL NOT complete the stage.

#### Scenario: No Java, labelled draft (AC-24.15)

- **WHEN** no Java runtime is installed and the agent finishes placement with a clean DRC
- **THEN** the stage completes with the board unrouted, and Draft quality names the missing Java runtime, the install hint and the unrouted count

#### Scenario: Unlabelled draft does not complete (AC-24.16)

- **WHEN** the router is unavailable and Draft quality does not mention it
- **THEN** the stage is not complete, and the gap says what the section must state

### Requirement: The agent places and sets rules, it does not hand-route

The layout-draft prompt SHALL tell the agent that routing is done by the router after its placement, and that its work is placement, the outline, and net-class widths and clearances. Every track-width or clearance constraint recorded with `nets` SHALL be met by those nets' net-class rule before the router runs; an unmet one SHALL keep the router from running and name the constraint.

#### Scenario: A width budget becomes a rule (AC-24.17)

- **WHEN** the registry records a track-width constraint with `min` 2.0 mm and `nets` VBUS, VOUT and GND, and the agent finishes placement without assigning those nets a net class of that width
- **THEN** the router does not run, and the attempt's result names the constraint and the nets

#### Scenario: The rule reaches the copper (AC-24.18)

- **WHEN** those nets are in a 2.0 mm net class and the board is routed
- **THEN** every new track on VBUS, VOUT and GND is at least 2.0 mm wide
