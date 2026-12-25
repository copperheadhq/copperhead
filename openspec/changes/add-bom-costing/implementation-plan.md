# BOM costing implementation plan

**Status** Draft for review in [#696](https://github.com/copperheadhq/copperhead/pull/696). This document describes proposed behavior and verification. [OpenSpec proposal](proposal.md) · [Design](design.md) · [Requirements](specs/bom-costing/spec.md) · [Task checklist](tasks.md)

## 1. Product decisions

Engineers need a rough answer to two questions. When starting a design, can part selection work toward a target? Once the BOM is ready, what will the required components cost for the intended build and where is the estimate incomplete?

1. **Standalone checker.** Accept an explicitly supplied BOM and price observations. Return the same result outside a KiCad project as Copperhead would for equivalent inputs.
2. **At the start of `create`.** Take an optional USD component budget per board and a build count. Use the target to guide choices during part selection.
3. **When the BOM is ready.** Estimate the accepted demand before schematic generation. Report cited prices, reported stock, missing lines and how the estimate compares with the target. If the current selection is over target, compare compatible options while the design is still reversible.

The estimate covers parts for an in-house build. Include only supported charges inseparable from an eligible purchase line. Exclude fabrication, assembly, freight, duties, taxes and currency conversion. JLCPCB assembly spend needs a separate model. Initial supplier coverage is standard US/USD cut tape. Broader packaging, marketplaces, negotiated price schedules and multi-supplier checkout are follow-on decisions.

## 2. Repository evidence and boundaries

| Area | Inspected behavior | Implementation consequence |
| --- | --- | --- |
| [#641 v2 manifest](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/parts/manifest.ts#L155) | The reader joins per-reference entries with shared component records. | Add a caller that uses the parsed manifest. Keep the calculator independent of manifest versions. |
| [#641 export filters](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/bom-export.ts#L319) | The cart omits certain rows before it groups them. | Derive required demand before exclusions. An omitted purchased part still affects pricing coverage. |
| [#641 quantity policy](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/bom-export.ts#L223) and [cart format](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/bom-export.ts#L525) | The export applies board count, spares and a passive spare floor. Distributor CSVs carry an MPN and quantity. | Share the quantity policy. Show differences between expected purchase quantities and export rows. Leave packaging unconfirmed when the CSV has no supplier SKU or pack. |
| [#585 verification policy](https://github.com/shashank-copperhead/copperhead/blob/128545901486fd2cb4fe52b1de56016a27177b31/openspec/changes/add-part-verification/design.md#L112) | Verification findings can block purchasing and web evidence has limited authority. | Respect blocked identities in the BOM adapter. Pricing cannot grant verification, change an acceptance or update its digest. |
| [#653 network boundary](https://github.com/shashank-copperhead/copperhead/blob/4dbc291f1c928eb76ee221105b70b8ffb93ddbd0/src/research/net.ts#L16) | Research separates network access from deterministic paths. | Route any eventual supplier calls through the reviewed boundary with explicit opt-in. Keep the standalone computation, export and check offline. |
| [Current create stages](https://github.com/copperheadhq/copperhead/blob/95f401bb71b65c0c514bc0ac6ae3a4f387415a1f/openspec/specs/SPEC.md#L166) and [configuration](https://github.com/copperheadhq/copperhead/blob/95f401bb71b65c0c514bc0ac6ae3a4f387415a1f/openspec/specs/SPEC.md#L474) | Part selection precedes schematic generation. Generic budgets enter the agent prompt as hard constraints. | Place the estimate at the part-selection boundary. Store explicit parts-budget intent separately from generic budgets and model turn limits. |

The pure calculator can land against main. Recheck dependencies against their integrated revisions before wiring the manifest, verification or network adapters.

## 3. Architecture and build sequence

```mermaid
flowchart LR
  Local[Standalone files] --> Demand[Normalized BOM demand]
  Create[Accepted BOM or candidate] --> Demand
  Sources[Supplied or approved source observations] --> Evidence[Eligibility and provenance]
  Demand --> Calculator[Pure calculator]
  Evidence --> Calculator
  Calculator --> Report[Estimate and coverage]
  Report --> Decision[Optional budget comparison]
  Decision --> Choice[Engineer selects design option]
```

Paths below are proposed. Choose final module names during the first implementation review.

| Increment | Implementation | Depends on | Review proof |
| --- | --- | --- | --- |
| 1A. Calculator | Put normalized offer types, validation and one-line price/stock selection in `src/costing/`. Add synthetic unit cases. | Main. | Independent enumerator agrees with the optimized search. No imports for project state, suppliers, clocks or models. |
| 1B. Standalone report | Add a file-based command that validates versioned inputs, builds one basket per supplier and renders estimates and missing reasons. | 1A. | Runs from an empty directory with only input files. One complete and one incomplete demo require no model, KiCad, network or credentials. |
| 2. Supplier adapter | Admit an approved source. Normalize exact variation data and retain only what the terms allow. Add explicit lookup and replay where permitted. | 1B and the approved network/data-use path. | One supported exact SKU carries matching storefront, currency, cited prices and legal order rules. Missing facts produce visible gaps. |
| 3. BOM estimate | Read the validated v2 manifest before cart filters, build normalized demand and call the reporter after part selection settles. | 1B and compatible manifest/export contracts from #641 and #585. Useful with supplied observations before live lookup. | Omitted connector remains visible, correct original quantities survive, cart files match their baseline, and a cold evidence cache does not start a lookup. |
| 4. Budget workflow | Capture intent at create startup and use the same checker for eligible alternatives at part selection. | 3 plus approved handling of price and budget data in the relevant display. | Attended skip, headless input, resume, over-target choice, and incompatible alternate all behave as specified. |

## 4. Standalone input and output contract

Proposed command form for 1B.

```sh
copperhead price estimate --bom ./demand.json --offers ./offers.json --as-of 2026-12-24T06:00:00Z
```

The command takes an injected evaluation time at the computation boundary. An omitted `--as-of` uses the clock once at entry. Evaluation is replayable with the same timestamp. JSON is the first interchange format. A future CSV importer would translate to it, including explicit quantities, without changing the calculator.

```json
{
  "schemaVersion": 1,
  "boards": 100,
  "budget": { "currency": "USD", "perBoard": "0.42" },
  "lines": [
    {
      "id": "controller",
      "refs": ["U1", "U2"],
      "manufacturer": "Example Devices",
      "mpn": "EX100",
      "demand": 200
    }
  ]
}
```

```json
{
  "schemaVersion": 1,
  "offers": [
    {
      "supplier": "Example Parts A",
      "storefront": "US",
      "currency": "USD",
      "manufacturer": "Example Devices",
      "mpn": "EX100",
      "sku": "EX100-CT",
      "pack": "cut_tape",
      "sourceUrl": "https://supplier-a.example/parts/EX100-CT",
      "observedAt": "2026-12-24T05:00:00Z",
      "quantityRule": { "minimum": 1, "step": 1, "origin": 0, "cap": "unbounded" },
      "priceBasis": "all_units",
      "tiers": [
        { "from": 1, "usdPerPiece": "0.20" },
        { "from": 250, "usdPerPiece": "0.15" }
      ],
      "fixedFeeUsd": "0.00",
      "stock": 220
    }
  ]
}
```

The example values and URLs are synthetic. Real observations need a permitted origin and admissible evidence. These examples use the proposed v1 keys. The implementation must validate units and values before any conversion or grouping.

| Contract area | Handling |
| --- | --- |
| Project input | Board count is a positive whole number. Line IDs are unique. Quantities are final demand including any caller-calculated spares. Amounts are decimal strings. References are display fields. |
| Missing attributes | A required line with absent identity or quantity remains a coverage gap. Zero demand is valid and means no purchase. A positive demand with zero-priced units still needs a valid price tier and order rule. |
| Offer identity | Preserve canonical manufacturer/MPN and exact supplier SKU/pack. Honor supplied pins. Do not guess matches or units from a family name. Share a canonical alias table only where the adapter can document it. |
| Invalid input | Reject malformed structure, duplicate IDs or invalid build inputs with a concise reason. Reject unusable observations by reason and continue evaluating independent lines. |
| Output | Show source link and time, SKU, pack, demand, order quantity, excess, stock shortfall, selected price tier, line total, priced/required coverage and budget outcome. Stable ordering follows line ID and supplier ID. |
| Completion | Proposed exit 0 for a report that evaluates, including partial or over-budget cases. Proposed exit 2 for malformed command inputs. A valid incomplete estimate must be visible in the output. No files are required beyond those explicitly passed. |

## 5. Quantity and spend algorithm

For each supplier, join each required line to eligible offers. Consolidate exact purchases before quantity rules, stock and fees. Keep the contributors to the grouped line for coverage. Unknown shared inventory can support a nominal result but cannot support a claim of stock coverage. The first source scope supplies one eligible regular cut-tape variation per identity and honors any explicit SKU/pack pin. Multiple unresolved variations produce an ambiguous match. No optimization across split packages or mixed suppliers is needed in this release.

Within each supported offer, sort a copy of the all-units tiers and reject duplicates. Require nonnegative rates and one known fixed charge per purchase line. Validate that all permitted demand-covering quantities in the order domain have a rate. An unsupported, truncated or ambiguous price schedule yields a reason, not a guessed cost. Use integer quantities and exact decimal amounts, for example integer microdollars with an explicit precision limit. Reject unrepresentable input at the boundary.

```text
For each eligible all-units tier:
  lo = max(required, MOQ, origin, tierStart)
  hi = min(cap, tierEndInclusive)
  q  = origin + step * ceil((lo - origin) / step)
  If q <= hi, compute unrounded fee + q * unit price.

Choose the smallest (unrounded extended cost, purchase quantity).
Repeat with hi also bounded by the variation's known stock.
```

Within a tier total cost is nondecreasing because its unit rate is nonnegative and its fee is fixed. The first legal quantity therefore suffices per tier. Comparing tiers accounts for buy-up, including nonmonotonic rates and thresholds skipped by the step. Ties prefer fewer units. Round the selected line half up to cents once and sum rounded lines. Return both demand shortfall and nominal purchase shortfall when stock is known. Distinguish zero from unknown. A current stock snapshot says nothing about shipping or lead time unless that is separately evidenced.

Reject conditional fees, graduated pricing, unverified order constraints and conflicting offer contexts from this computation. For example, a $15 fee waived at 100 units introduces an additional cost boundary. A published but incomplete price can appear as a cited reference with its quantity and basis. Exclude it from basket amounts and budget decisions.

## 6. Coverage, ranges and budget decisions

Evaluate baskets under the same demand IDs, build count, currency, cost scope and price basis. For each supplier, report the cheapest eligible nominal basket and the cheapest eligible stock-covered basket separately. Only a completely priced basket contributes to the nominal range. Only a completely priced basket with established availability contributes to the stock-covered range. Use the minimum and maximum across those comparable baskets and keep the supporting supplier count and citations. One qualifying basket produces a point estimate. There are no weighted averages or confidence intervals.

If there is no complete basket, report each available supplier subtotal with its own coverage and gaps. Never sum partial baskets across suppliers or label a zero priced subtotal as a free build. Even if all lines have nominal prices, an unknown or insufficient stock result can make the stock-covered budget indeterminate. Display both amounts when they differ. The range describes observed offers and excludes all other costs and potential suppliers.

At 100 boards and a target of $0.42 per board, the build target is $42.00. Compare integer cents at build scale. Show per-board amounts for readability with their build basis.

| Basket evidence | Budget state |
| --- | --- |
| Target absent | Report cost and coverage without a budget comparison. |
| No parts require purchase | Report no purchase required. |
| Target exists and no complete stock-covered basket | Indeterminate. Show availability or coverage gaps. |
| Every observed complete stock-covered basket is at or below target | Observed options within target. |
| Every observed complete stock-covered basket is above target | Observed options over target. |
| Both outcomes are present | Some observed options meet the target. Name them. |

### Worked example

| Offer | Nominal | Covered by reported stock | Explanation |
| --- | ---: | ---: | --- |
| Example Parts A, $0.20 from 1 and $0.15 from 250, stock 220 | $37.50 for 250 | $40.00 for 200 | Demand is covered at 200. The nominal discount has a 30-unit stock shortfall. |
| Example Parts B, $0.22 from 1, stock 500 | $44.00 for 200 | $44.00 for 200 | One tier and enough stock. |

Show a stock-covered range of **$40.00–$44.00** and identify A as within the $42.00 target. The $37.50 result appears separately as nominal with a shortfall. Add one required but unpriced connector and both formerly complete baskets become partial. Report one of two required lines priced and an indeterminate budget, even if a subtotal falls below target.

## 7. Supplier evidence and display safeguards

1. Confirm an approved means of acquiring, displaying and retaining each source's observations and derived values. Use official APIs or approved product-page routes where applicable. Store only allowed fields with the minimum required retention. Use synthetic offers for code review, screenshots and CI.
2. Start with one source that can establish exact SKU, pack, currency, storefront, tier coverage, order constraints and fees for at least one case. Check the current official schemas and document unsupported fields. The inspected v4 ProductVariation model exposes standard tiers, variation stock and minimum order quantity. Its manufacturer standard package does not demonstrate the order step or origin. A quantity-specific response supports only the quantity and items it returns. [Official schema](https://developer.digikey.com/node/2360/oas-download) · [Quantity pricing docs](https://developer.digikey.com/products/product-information-v4/productsearch/pricingoptionsbyquantity)
3. Admit only observations with matching returned context and successful, attributable evidence. Distinguish no source, SKU mismatch, currency or storefront fallback, unknown increment, unreadable data, stale observation and unavailable stock. The proposed maximum age is 24 hours from retrieval, with future timestamps rejected. Fresh verification alone cannot renew an older price.
4. Route opt-in lookups through the reviewed shared egress and quotas. Keep one acquisition per applicable SKU and evidence context for reuse across build counts where permitted. A cold or stale store yields explicit gaps during ordinary offline work. No automated refresh from the pricing report, export or check.
5. Keep restricted observations and derived numbers out of committed BOMs, verification records, logs, CI, transcripts and hosted model prompts. Test failure paths and captured output. Where a display surface cannot enforce the source's terms, keep it disabled. If first-source order coverage is inadequate, continue with safe standalone file input and report what remains unevaluable. [DigiKey API agreement](https://developer.digikey.com/api-user-agreement)

## 8. BOM adapter and budget integration

### Estimate a settled BOM

1. Read the validated v2 entries after the existing part-selection gate settles the BOM. Derive demand from entries before supplier-specific filtering. Only fitted and explicitly purchased off-board items create demand. DNP and no-part features do not.
2. Group identical buying identities and apply the existing spare rule once per compatible group. Keep references with disputed identity or passive classification visible. Honor component supplier pins and current verification vetoes. Unverified, missing MPN and vetoed required references remain unpriced.
3. Send the resulting demand to the same checker before schematic generation. Use permitted local observations. A pricing failure produces an advisory status and leaves the validated BOM intact. Stock changes cannot alter verification, acceptance digests or export gates.
4. When comparing to a generated cart, compare visible MPN and quantities, report omitted lines, and report unknown packaging parity for an MPN-only export. Keep CSV output byte-identical to its pre-feature baseline. The existing assembly export is outside the estimate.

### Capture a budget and compare alternatives

1. At `create` startup resolve a structured explicit target, restored intent on resume, or one optional attended prompt. An explicit skip bypasses the prompt. A headless run reads supplied input or continues with no target. Reject conflicting valid inputs with an actionable explanation. Keep amount, currency, basis, count and provenance in typed costing intent. Reuse on resume and keep it separate from `budgets` and turn limits.
2. During part selection, use the target to evaluate preliminary requirements and affordable eligible options when pricing is available. Treat the settled BOM estimate as the coverage checkpoint. A missing or partially priced BOM cannot prove whether the target is met.
3. Above target, report the largest priced contributors and compare a shortlist of recorded or reviewed alternatives. First screen each for electrical requirements, package fit, footprint and pin mapping, ratings at actual operating conditions, and any changed companion parts. A cheaper family or pin-incompatible package is disqualified.
4. Reprice the entire candidate basket and original against the same evidence snapshot and assumptions. Consolidate shared SKU demand, recheck stock and MOQ, and compare complete stock-covered spends where supported. If availability or compatibility is unresolved, show the relevant gaps and withhold savings claims.
5. Let the engineer accept a viable alternative, retain the selection, or revise the target. Applying a decision still uses normal design and verification gates. After freeze, use the regular OpenSpec-gated edit flow and run ERC and applicable DRC. Keep removal of a specification, a budget increase or substitution behind an explicit user decision.

## 9. Verification and release criteria

| Area | Cases to exercise | Expected result |
| --- | --- | --- |
| Arithmetic | Buy-up wins, higher tier loses, zero price, nonmonotonic tiers, exact tie, fractional cent, fixed fee | Minimize exact cost before rounding. Apply the fee once. Favor smaller order on ties. |
| Quantity rules | MOQ, nonzero origin, step skipping tiers, exact cap, first legal quantity beyond cap, unknown cap or increment | Accept only feasible schedules with complete data. Explain an unknown separately from an infeasible order. |
| Stock | 220 available for 200 required and a 250 break, empty and unknown stock, two lines sharing an inventory pool | Keep stock-covered and nominal results distinct. Do not allocate the same stock twice. |
| Offer admission | Wrong MPN, wrong packaging, USD fallback from different locale, duplicate tier, stale or future evidence, unexplained adjusted quantities | Show reason and provenance. No invalid offer contributes to a basket. |
| Reporting | Complete point, comparable mixed range, missing connector and empty BOM | Produce the supported amount and coverage. Omitted required lines remain visible. |
| Export parity | Fitted/unverified/off-board/DNP/no-part cases, passive floor once on a grouped purchase, MPN-only cart | Correct denominator, unchanged cart golden files and explicit mismatch evidence. |
| Budget behavior | Attended skip, headless input, conflicting inputs, resumed run, exactly at target, range straddles target, indeterminate | Stable intent and verdicts. No silent target change or input prompt in a headless run. |
| Alternatives | Safe lower-cost option, swapped pins, partial candidate data, conflicting shared stock and more companion parts | Reprice full candidate. Reject or flag unsupported alternatives and preserve original design until a choice is approved. |
| Release invariants | Standalone clean-directory run, disabled source, no credentials, offline `check` and `export bom`, restricted-output error paths | No new provider calls or edits. Restricted data stays out of disallowed surfaces. |

Implementation evidence per PR. Run targeted tests, the regular offline suite, typecheck, build, Markdown lint and strict OpenSpec validation. Compare the tier optimizer with a brute-force enumerator on bounded synthetic quantities, randomized tier order, several step origins and stock caps. Exercise the changed entry point in the repository's manual sandbox and attach synthetic-only visual evidence. Capture before/after cart golden bytes for the integration. Update the product spec and acceptance criteria with each approved behavior change. Record genuine skips and unavailable dependencies.

Measure first-source coverage on representative BOMs before exposing live pricing. Record priced required lines over total required lines, stock-covered line count, unresolved reasons and incremental lookup count for each build size. Avoid a release claim based on a single eligible component.

## 10. Decisions requested in review

1. Confirm the independent core and synthetic tests as the first code slice, followed by a small file-based report.
2. Confirm the US/USD component-only basis, the initial eligible source and the proposed evidence age.
3. Confirm the pre-schematic BOM checkpoint and how it should notify an attended run without making finding prices a prerequisite for passing electrical review.
4. Confirm per-board budget input and persisted build count for repeatable runs. Agree on the exact CLI names and intent storage before wiring the pipeline.
5. Confirm which internal proof is acceptable for the first release and where supplier-derived numbers may be displayed before budget-guided candidate comparison is enabled.
