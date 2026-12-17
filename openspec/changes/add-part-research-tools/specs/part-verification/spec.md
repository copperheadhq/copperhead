# part-verification: Delta Spec

## ADDED Requirements

### Requirement: Datasheet citations are advisory evidence

`parts verify` SHALL read `docs/parts.citations.json` and, for each citation whose datasheet is in the local cache with a matching text hash and whose quote is on the cited page, record a lookup with source `datasheet` and a fact with the `text-quote` locator, the quote as `raw`, and a value read by the manifest's unit parser and the field's label table, compared through the registry comparator. Datasheet verdicts SHALL have the advisory tier of web verdicts: they SHALL NOT count toward VERIFIED or CONFLICT, a datasheet mismatch SHALL refuse the export until accepted, and a datasheet match SHALL NOT make a part verified. A citation that is not checkable SHALL record no fact.

#### Scenario: Datasheet disagrees with the manifest

- **WHEN** C5's manifest voltage is 25V and its cited datasheet quote on page 3 reads "Rated voltage: 16 V"
- **THEN** C5's record holds a datasheet mismatch for `voltage`, C5's status is unchanged by it, and `export bom` refuses C5 until the mismatch is accepted

#### Scenario: Datasheet agrees

- **WHEN** every cited spec of R1 matches its datasheet and no supplier source checked R1
- **THEN** R1 is UNCONFIRMED, not VERIFIED
