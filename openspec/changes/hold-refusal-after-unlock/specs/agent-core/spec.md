# Spec Delta

## ADDED Requirements

### Requirement: A refusal is not decided against a stale tool list

The loop SHALL answer, and not run, a `finish` with `outcome: "refuse"` when tools missing from its reply's tool list have become available by the time the loop reaches it (AC-3.27). Its result SHALL name those tools, and the transcript SHALL record `tool-not-run`. A `finish` with `outcome: "done"` SHALL NOT be held back for this reason.

#### Scenario: The stage 6 reply that refused for want of export_outputs

- **WHEN** one reply calls `propose_change`, `validate_change` (which passes), and `finish` with `outcome: "refuse"`, citing a missing export tool
- **THEN** that `finish` gets a tool result beginning `not run: this refusal was written before validate_change in this reply unlocked`, naming `export_outputs` among the tools, and the transcript records `tool-not-run` with name `finish`
- **AND** the next reply's tool list includes `export_outputs`, and a refusal in that reply ends the run as refused

#### Scenario: A reply that unlocked nothing

- **WHEN** a reply calls `validate_change` with no proposal, so it fails, and then `finish` with `outcome: "refuse"`
- **THEN** the run ends as refused, with no `tool-not-run` event

#### Scenario: A done after a same-reply unlock

- **WHEN** a reply calls `propose_change`, `validate_change` (which passes), and `finish` with `outcome: "done"`
- **THEN** that `finish` is dispatched, and its own gates decide whether the run ends

### Requirement: The prompt names the gated tools

The base workflow prompt SHALL name every tool that unlocks only after `validate_change` passes, and SHALL tell the model not to refuse for want of a tool before then.

#### Scenario: export_outputs is named as gated

- **WHEN** the base workflow prompt is built
- **THEN** it names `export_outputs` among the tools absent until validation passes
