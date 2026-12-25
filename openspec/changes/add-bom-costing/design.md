# Component pricing design

## Context

Pricing has two entry points in `create`. Capture a user-supplied target before part selection, then estimate the validated BOM before schematic generation. The standalone checker also accepts a supplied BOM without an initialized project.

At the inspected #641 revision, v2 manifest entries join reference designators with shared component and supplier data. The cart exporter filters rows before grouping and its distributor CSV identifies parts by MPN. Reading only the CSV can miss demand or price a different packaging choice. Part verification and research egress remain separate work. [Manifest](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/parts/manifest.ts#L155) · [Export](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/bom-export.ts#L525) · [#585](https://github.com/copperheadhq/copperhead/pull/585) · [#653](https://github.com/copperheadhq/copperhead/pull/653)

## D1. Call one checker from either workflow

```mermaid
flowchart LR
  File[Supplied BOM] --> Demand[Normalized demand]
  Manifest[Validated manifest adapter] --> Demand
  Candidate[Budget candidate] --> Demand
  Source[Approved supplier or supplied observations] --> Evidence[Normalized evidence]
  Demand --> Core[Pure price checker]
  Evidence --> Core
  Core --> Report[Local estimate and coverage]
  Core --> Budget[Create budget assessment]
  Budget --> Decision[Engineer reviews options]
```

The proposed `src/costing/` module takes versioned demand and normalized observations as values. Use an explicit evaluation time for freshness. The file command owns parsing and rendering. Supplier adapters own retrieval. The module performs no I/O and needs no KiCad, repository, network, clock, credential or model access. Test import boundaries.

| Object | Required information |
| --- | --- |
| Demand | Build count, stable line IDs, whole-unit quantities including any caller-calculated spares, exact manufacturer and MPN when known, optional SKU and package pins, and display references. Unresolved required lines retain their reason and their quantity when known. |
| Observation | Supplier, storefront, USD, exact matched SKU and pack, source URL, retrieval time and price basis. Order evaluation also needs all-units tiers, minimum, step, origin, cap or explicit unrestricted status, known fixed charge (including zero), and variation stock where available. |
| Result | Estimated line amounts and quantities, missing reasons, stock gaps, source and timestamp, priced/required coverage, applicable estimate or range, and advisory budget status. |

Reject duplicate demand IDs. Group compatible rows that share a purchase SKU before applying tiers, fees or stock. Avoid double allocation when multiple lines draw from one inventory pool. The initial report compares single-supplier baskets. Split orders, shared basket charges and substitution across packages require further scope.

## D2. Choose quantities by total cost

For each eligible tier, find the smallest legal purchase quantity that covers demand and MOQ, falls within the tier and applicable cap, and takes the form `origin + n × step` with nonnegative integer `n`. For the stock-covered result, also bound the quantity by reported variation stock. With nonnegative all-units prices and one known constant fee per purchase line, the first legal quantity within a tier minimizes spend in that tier. Compare exact spend across tiers and use fewer units on ties. Round each selected line once to cents, half up, then sum those cents. Use exact decimal or scaled integer arithmetic.

Return separately the lowest nominal order cost and the lowest order cost covered by reported stock. Distinguish unknown stock, insufficient stock and zero. Reject conditional fees, graduated pricing and incomplete rules for this calculation. A cited listed price with ambiguous order terms can appear as a reference at its stated quantity. It contributes neither to estimated totals nor budget verdicts. Pack size or MOQ alone cannot establish an order increment. Reconcile adjusted quantities in any future quantity-specific response. [DigiKey v4 schema](https://developer.digikey.com/node/2360/oas-download) · [Quantity pricing](https://developer.digikey.com/products/product-information-v4/productsearch/pricingoptionsbyquantity)

Synthetic example. At 100 boards with two ICs each, 200 units at $0.20 costs $40.00. A 250-unit tier at $0.15 lowers nominal cost to $37.50, with 30 units short at reported stock of 220. A second supplier covers the same demand at $44.00. The stock-covered range is $40.00–$44.00. A $0.38-per-board target sets a $38.00 build budget, below that observed range.

## D3. Define the price range and evidence rules

Start with one approved path for standard US/USD pricing and regular cut tape where the ordering rules are available. Add more sources after validating like-for-like inputs. Exact manufacturer, MPN, SKU, pack, storefront, currency, quantity basis and freshness determine whether an observation is eligible. Each priced result cites a supplier product page or other approved URL and reports the time the observation was captured. Use a proposed 24-hour freshness limit independent of verification. No supplier weights or averaged prices.

Each supplier contributes at most one cheapest complete basket per basis, nominal or stock-covered. Compare baskets with the same build, required parts, scope and currency. Their minimum and maximum are the observed range. One complete basket gives a point estimate. With no complete basket, show priced subtotal and missing lines, or the reasons no subtotal exists. Never combine partial baskets to imply complete coverage. A nominal range cannot establish a stock-covered budget. An observed range describes only the eligible estimates considered, with no guarantee of checkout price or arrival.

Before enabling a real source, confirm permission for retrieval, derivation, attribution, local retention and display. Use synthetic data in public tests, screenshots and CI. Keep restricted data out of logs, agent transcripts and model prompts. When a proposed display or storage path lacks approval, leave it disabled. If a supplier lookup is added, reuse the reviewed research network boundary and quotas with explicit opt-in. Reuse of #653 evidence requires a matching successful response for exact locale, SKU and price context. A web verification match alone supplies neither order data nor permission. [DigiKey API agreement](https://developer.digikey.com/api-user-agreement) · [Current egress boundary](https://github.com/shashank-copperhead/copperhead/blob/4dbc291f1c928eb76ee221105b70b8ffb93ddbd0/src/research/net.ts#L16)

## D4. Integrate with the BOM before cart filters

Use the validated v2 manifest to build demand after the part-selection stage has completed. Include fitted and purchased off-board parts. Exclude DNP and no-part board features. Account for unverified, missing MPN and blocked references in coverage. Reuse the distributor quantity policy including the passive spare floor once per group. Report identity and passive-classification conflicts deterministically. Preserve existing verification vetoes and export files. If comparing with a cart, show observable MPN/quantity differences and mark packaging unverified when the cart omits it. The hook reads only permitted local evidence by default and the program remains useful with no price data. [Filters](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/bom-export.ts#L319) · [Quantity rule](https://github.com/shashank-copperhead/copperhead/blob/8d1dbbb3d20622cf2ac498518a8ff16a00450781/src/kicad/bom-export.ts#L223) · [Verification vetoes](https://github.com/shashank-copperhead/copperhead/blob/128545901486fd2cb4fe52b1de56016a27177b31/openspec/changes/add-part-verification/design.md#L112)

## D5. Steer part selection with an optional target

Propose an optional USD parts budget per board and an explicit build count. In an attended flow, ask once before stage one if the user supplied neither a target nor a skip. Headless runs take explicit inputs or proceed without a target. Persist only user intent (amount, currency, basis, count and source) for consistent resume. Compare build spend in cents against per-board target × build count. Prefer a typed costing field because existing generic `budgets` entries become hard prompt constraints. Report conflicting inputs for a decision. [Create pipeline](https://github.com/copperheadhq/copperhead/blob/95f401bb71b65c0c514bc0ac6ae3a4f387415a1f/openspec/specs/SPEC.md#L166) · [Existing budgets](https://github.com/copperheadhq/copperhead/blob/95f401bb71b65c0c514bc0ac6ae3a4f387415a1f/openspec/specs/SPEC.md#L474)

| Stock-covered evidence | Report |
| --- | --- |
| Target omitted | Estimate only. |
| No complete comparable basket | Indeterminate, with missing evidence. |
| Maximum at or below target | Observed range within target. |
| Minimum above target | Observed range over target. |
| Some estimates at or below target and some above | Identify the observed options that meet the target. |

Above target, identify cost drivers and propose compatible alternatives before the schematic stage. Rerun complete baskets for the baseline and alternatives with the same evidence snapshot, build and budget. Check electrical requirements, ratings, footprint, pinout, companion components and proven availability. Suppress unsupported savings. Present the required trade-offs and let the engineer accept a compatible option, retain the design, or adjust the target. A change after design freeze uses the existing spec-gated edit, ERC and applicable DRC. Keep prices out of committed verification records and keep `check` and `export bom` offline.

## Open decisions

- Select the first approved source and measure eligible coverage on a representative BOM before offering live prices.
- Confirm CLI names, user intent storage and the manual sandbox demonstration during review.
- Recheck the current heads of #641 and #653 before building the respective adapters. The standalone slice can use main and synthetic fixtures.
