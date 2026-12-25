# supplier-bom-export: Delta Spec

## ADDED Requirements

### Requirement: A supplier package mismatch refuses the part

`export bom` SHALL refuse a part whose footprint fails the build-readiness package rule against a supplier fact, whatever the flags, unless that finding is accepted, naming the ref, the footprint, the supplier package and the supplier part number.

#### Scenario: Wrong land pattern

- **WHEN** U5's footprint is 1×1 mm and its LCSC package is `DFN-4(2x2)`, with no acceptance
- **THEN** `export bom --supplier jlcpcb` exits non-zero naming U5 and writes no CSV
