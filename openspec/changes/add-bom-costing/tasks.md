# Implementation sequence

## 1. Standalone checker

- [ ] 1.1 Confirm the proposed input shape, scenario rules and manual demonstration with reviewers.
- [ ] 1.2 Implement normalized input validation, tier selection, exact money, fees and independent stock outcomes.
- [ ] 1.3 Add the local input and report entry point. Keep the core isolated from project and provider imports.
- [ ] 1.4 Add synthetic cases for quantity breaks, MOQ, step and origin, caps, fees, exact ties, rounding, unknown stock, missing price, mixed currencies and kind of package. Compare the optimizer with an independent bounded enumeration.
- [ ] 1.5 Test point, range and partial output, citations and coverage. Run one complete and one partial case in the manual edit sandbox and capture synthetic-only visual evidence.

## 2. Approved source path

- [ ] 2.1 Confirm first source, locale, order metadata and the allowed retrieve, show, retain and derive paths. Document unavailable fields and assess coverage on a representative BOM.
- [ ] 2.2 Add a separate opt-in adapter through shared egress and quotas. Handle missing or failed data, adjusted quantity, currency fallback, ambiguous variation and freshness with fixtures.
- [ ] 2.3 Test offline replay when permitted and verify that receipts, prices and credentials stay outside restricted surfaces.

## 3. Estimate at BOM creation

- [ ] 3.1 Recheck #641 and #585 on the integration base. Convert validated v2 demand before export filtering and reuse the quantity and spare policy.
- [ ] 3.2 Call the checker before schematic generation. Test omitted required rows, DNP, off-board rows, conflicting identities, spare grouping, export mismatch and unavailable source.
- [ ] 3.3 Verify cart golden bytes and offline behavior, and confirm price data cannot change verification or acceptance records.

## 4. Budget during part selection

- [ ] 4.1 Confirm the per-board target and build count inputs. Implement optional attended input, non-interactive opt-out and resume with the same user intent.
- [ ] 4.2 Recheck baseline and candidates against the same demand rules and evidence snapshot. Test the over, within, mixed and indeterminate cases and an electrically incompatible cheaper part.
- [ ] 4.3 Verify that a budget miss offers a choice and leaves design changes behind the existing review and electrical verification gates.

## Verification for each implementation PR

- [ ] Record the exact base, test commands and results. Run targeted tests, the offline suite, typecheck, build, Markdown lint and strict OpenSpec validation.
- [ ] Update the applicable product spec and acceptance criteria alongside landed runtime behavior. Keep this planning change unarchived until the approved scope is implemented and verified.
