# agent-core — Delta Spec

## ADDED Requirements

### Requirement: `missing-symbol` refusal blocker

The `finish` tool SHALL accept, with `outcome: "refuse"`, a blocker of kind `missing-symbol`: `{kind, mpn, lcsc}`. `mpn` SHALL be a non-empty string. `lcsc` SHALL be either an LCSC id (`C` followed by digits) or null when the brief or manifest does not give one; any other value SHALL be rejected naming the field, and the run SHALL continue rather than end.

A `missing-symbol` blocker SHALL be verified without a constraint-registry key, because the part is required and has no installed symbol by construction, unlike a `constraint-conflict`, whose registry key still decides verification. It SHALL be carried to the run result and the `run-refused` transcript event with `verified: true`.

When the run ends, the summary SHALL print each missing symbol on one line with the MPN, the LCSC id when known, and the exact command `copperhead symbols fetch <LCSC-id>` (or `copperhead symbols fetch <LCSC-id>` as a placeholder when the id is unknown).

#### Scenario: Required part with no installed symbol

- **WHEN** the agent calls `finish` with `outcome: "refuse"` and a blocker `{kind: "missing-symbol", mpn: "TPS61023DRL", lcsc: "C180352"}`
- **THEN** the run ends refused, the result carries the blocker as verified, and the summary names `copperhead symbols fetch C180352`

#### Scenario: Malformed LCSC id

- **WHEN** a `missing-symbol` blocker's `lcsc` is `"not-an-id"`
- **THEN** the tool result names `blockers[0].lcsc` as invalid, the tool call fails, and the run continues

#### Scenario: A missing symbol outranks a registry claim

- **WHEN** the refusal carries a `missing-symbol` blocker and the registry does not hold a matching key
- **THEN** the `missing-symbol` blocker is still verified and the run stops for a human decision
