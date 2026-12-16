# add-part-verification: Proposal

## Why

After add-structured-part-specs, every part in `docs/parts.intent.json` says what it is: MPN, manufacturer, supplier numbers, typed specs with their test conditions. Nothing yet checks that those claims are true. A one-character MPN slip names a real but different part; an LCSC number copied from the wrong row makes JLCPCB place something else (#535: JLCPCB places by LCSC number and ignores the MPN); a 16 V capacitor typed as 25 V exports cleanly. Only the supplier's catalog can catch these, and today nobody asks it.

The check has to be deterministic and auditable: a verdict a reviewer cannot reproduce is an opinion, and an LLM reading a product page is not a checker. Research on the supplier APIs (DigiKey v4, Mouser, Nexar, LCSC, JLCPCB OpenAPI, jlcparts) also showed the plan's first idea, committing raw responses to git as evidence, is forbidden or unlicensed for every source: Nexar caps storage at 24 hours, Mouser forbids caching, DigiKey forbids disclosure to third parties, and LCSC/JLCPCB grant no data license. The design keeps raw responses local and commits only what the verdicts need.

## What Changes

- **`copperhead parts verify`**: looks each part up by supplier part number (MPN + manufacturer as fallback), extracts facts through fixed per-source mapping tables, compares them with the manifest through the comparator of add-structured-part-specs D13, and gives each part VERIFIED, CONFLICT or UNCONFIRMED with a per-field proof. LLM-free. The only networked `parts` command.
- **Sources (bring your own free keys):** LCSC official API, JLCPCB Components OpenAPI, DigiKey Product Information v4; the unofficial LCSC product endpoint only behind an explicit opt-in. A source without credentials is "not checked", never "passed". Not supported: Mouser (forbids storing any response, so no evidence can exist), Nexar (24-hour storage cap, 100-part lifetime free tier), JLCPCB website endpoints (`robots.txt` disallows `/api`), datasheet parsing (not deterministic). A keyless jlcparts snapshot source is planned behind a spike.
- **Three layers of evidence.** Raw responses are stored byte-for-byte, content-addressed, in a gitignored local store. Extracted facts (value as the source wrote it, a JSON Pointer to it, the response hash) and verdicts go in a committed `docs/parts.verification.json`, with a digest of the part data the verdicts read, the policy digest and the `asOf` date they were computed from. The file is pretty-printed for readable diffs; its hash is taken over the canonical form. A source whose terms forbid disclosure commits verdicts and hashes only, no values.
- **Verdicts are a pure function** of facts, resolved component, policy and `asOf`. `--offline` recomputes from the local store, needs no credentials and reuses each record's `asOf`; `check` (still network-free) recomputes verdicts from the committed facts (DigiKey's verdict-only records are checked by shape instead), recomputes every status rather than trusting the stored one, reports a record whose verified data changed since (rewording a rationale is not such a change), warns on a record older than the lifecycle age, and fails on a CONFLICT or a record that does not recompute.
- **Package is compared where the footprint determines it** (chip passives). For ICs and other MPN-identified parts the ordering code fixes the package and stage 3's pad check covers the footprint, so package is recorded but not required for VERIFIED.
- **One record per component; partial reruns merge per (component, source).** Rerunning one part or one source never erases another source's result, so a conflict cannot be cleared by asking a friendlier source.
- **`copperhead parts accept`** records a human's decision that a supplier's catalog is wrong about one field, with a reason, bound to that exact value and the part data it was compared with. An accepted mismatch is listed but does not block; a change to either reopens it. MPN and manufacturer mismatches cannot be accepted; an obsolete part can be, with a reason (stock on hand).
- **The export refuses a part with a current CONFLICT**, whatever the flags; an accepted mismatch does not refuse it. A part whose current status is VERIFIED is ordered without a person also setting `verified`.
- **Network boundary**: this change builds the one egress module (`net.ts`) with named profiles; add-part-research-tools adds its own profile instead of building a second module. The `verification` profile: fixed per-source HTTPS host allowlist in code, no redirects, private addresses refused, time and size caps, per-source rate budgets, retries that never change a verdict. A test proves network code is unreachable from `check`, `export` and the offline `parts` commands.
- **One secret rule set**, shared with add-part-research-tools: secrets live only in env vars; transcripts redact them, evidence and committed files refuse to be written if one appears.
- **One part status.** The verification record is the only place a part's status and lifecycle verdict live; add-part-research-tools drops `VERIFIED(datasheet)` and its own lifecycle check. The record format leaves room for datasheet citations as a second evidence kind later.

## Capabilities

### New Capabilities

- `part-verification`: supplier lookups, fact extraction, verdicts, the evidence store, the verification record, offline recompute.

### Modified Capabilities

- `cli-surface`: `parts verify`, `parts accept` and `parts evidence gc`.
- `safety-rails`: the scoped network boundary; `check` and `export` stay network-free.
- `supplier-bom-export`: a current CONFLICT refuses the export; an accepted mismatch does not; a current VERIFIED counts as verified.

## Impact

- **Code**: new `src/research/net.ts` (egress), `src/research/evidence.ts` (store, index, pointer), `src/research/sources/{lcsc,jlcpcb,digikey,lcsc-web}.ts`, `src/research/maps/*.ts` (parameter mapping tables), `src/research/verify.ts` (lookup, extract, verdict), `src/research/record.ts` (record read/write/recompute); `src/commands/parts.ts`, `src/commands/check.ts`, `src/commands/export.ts`, `src/util/redact.ts`, `.gitignore` template.
- **Depends on** add-structured-part-specs groups 5–8 and 10 (components, comparator, registry rules, MPN keys, manufacturer table, canonical hash).
- **Relation to add-part-research-tools**: this change lands its D1 egress module and the secret-redaction part of D9; the agent research tools, datasheet cache and stock/price snapshots stay there. That change is amended in this PR (its D1, D3, D7, D8, D9, tasks and deltas) so the two plans agree: it extends `net.ts` with a research profile, shares one redaction rule set, defaults to the sources supported here instead of Nexar, commits supplier data only at the levels of D10 here, takes lifecycle from the verification record, and drops `VERIFIED(datasheet)`. Its status note says the rest still needs a refresh for the version 2 manifest before it is implemented.
- **Unchanged contracts**: `check`, `export`, `parts check|render|import` stay LLM-free and network-free (AC-2.1); no LLM call anywhere in verification; no new runtime dependency.
- **Specs**: SPEC.md §3 CLI surface, §7 safety rails (a scoped network boundary for `parts verify`), new AC-25.x.
