# Spec Delta

## ADDED Requirements

### Requirement: Spec-seed names its gap

When the spec-seed stage is not complete, the pipeline SHALL name what is missing, both to `finish` during the stage's run and to the retry diagnosis after it (AC-15.47). The stage prompt SHALL ask for the budgets under a "## Budgets" heading.

#### Scenario: Budgets under other headings

- **WHEN** the stage writes `docs/SPEC.md` with its budgets under "Electrical requirements" and "Cost requirement", and no heading naming Budgets
- **THEN** `finish` is refused with `the spec-seed contract is not met: docs/SPEC.md has no heading that names Budgets`, saying to put the budgets under a "## Budgets" heading

#### Scenario: An empty Budgets section

- **WHEN** the Budgets section holds only HTML comments or subheadings
- **THEN** the gap names that section by its heading and says it has no content

#### Scenario: A retry hears the gap

- **WHEN** a spec-seed attempt ends without the heading
- **THEN** the retry diagnosis receives the same specific gap, not "no usable artifact was produced"

#### Scenario: A filled section completes

- **WHEN** `docs/SPEC.md` has "## Budgets" with budget lines under it, directly or in subsections
- **THEN** the stage is complete and `finish` is not refused for it
