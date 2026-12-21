# docs-memory delta spec

## ADDED Requirements

### Requirement: Layout constraints name their nets

`record_constraint` SHALL accept an optional `kind` (`track-width` or `clearance`) and an optional `nets` list on a constraint. Every net named SHALL exist in the schematic netlist when one exists, or the call SHALL fail naming the unknown nets. A constraint with `kind` and `nets` SHALL be stored with both. Constraints recorded without them SHALL keep their current meaning.

#### Scenario: A width budget names its nets (AC-24.19)

- **WHEN** the agent records `trace.min_width_3A_nets_mm` with `min` 2.0, `kind` `track-width` and `nets` VBUS, VOUT, GND
- **THEN** the registry holds the constraint with that kind and those nets, and its DECISIONS/constraint dual-write obligations are opened as for any constraint

#### Scenario: An unknown net is refused (AC-24.20)

- **WHEN** the schematic has no net named VBUS_IN and the agent records a constraint naming it
- **THEN** the call fails, names VBUS_IN, and the registry is unchanged
