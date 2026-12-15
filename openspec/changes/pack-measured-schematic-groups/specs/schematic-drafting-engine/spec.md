## ADDED Requirements

### Requirement: Fit measured groups on the smallest eligible paper

The engine SHALL search for an ordered packing of the measured group boxes on smaller candidate sheets and on the selected sheet if its wrap would overflow. It SHALL move whole groups on the grid, retain at least four grid units of separation, respect the frame and title block, and honour a pinned paper. Each later box SHALL be to the right of or below each earlier box in the resolved order.

#### Scenario: A4 buck converter

- **WHEN** the eight groups from issue #470 are drafted on A4
- **THEN** every group fits inside the frame clear of the title block with unchanged netlist topology and no new ERC or legibility errors

#### Scenario: Search terminates

- **WHEN** the search has tried 50,000 candidate positions on a sheet or exhausted the ordered placements
- **THEN** it keeps the shortest complete fit found, breaking ties by width and then traversal order
- **AND** if it found none, it retains the existing layout for the usual retry or overflow handling, stopping before a retry would leave less than one grid unit of usable height
