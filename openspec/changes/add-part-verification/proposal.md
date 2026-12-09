# add-part-verification: Proposal

## Why

After add-structured-part-specs, every part in `docs/parts.intent.json` says what it is: MPN, manufacturer, supplier numbers, typed specs with their test conditions. Nothing yet checks that those claims are true. A one-character MPN slip names a real but different part; an LCSC number copied from the wrong row makes JLCPCB place something else (#535: JLCPCB places by LCSC number and ignores the MPN); a 16 V capacitor typed as 25 V exports cleanly. Only the supplier's catalog can catch these, and today nobody asks it.

The check has to be deterministic and auditable: a verdict a reviewer cannot reproduce is an opinion, and an LLM reading a product page is not a checker. Research on the supplier APIs (DigiKey v4, Mouser, Nexar, LCSC, JLCPCB OpenAPI, jlcparts) also showed the plan's first idea, committing raw responses to git as evidence, is forbidden or unlicensed for every source: Nexar caps storage at 24 hours, Mouser forbids caching, DigiKey forbids disclosure to third parties, and LCSC/JLCPCB grant no data license. The design keeps raw responses local and commits only what the verdicts need.

## What Changes

- **`copperhead parts verify`**: looks each part up by supplier part number (MPN + manufacturer as fallback), extracts facts through fixed per-source mapping tables, compares them with the manifest through the comparator of add-structured-part-specs D13, and gives each part VERIFIED, CONFLICT or UNCONFIRMED with a per-field proof. LLM-free. The only networked `parts` command.
- **Sources (bring your own free keys):** LCSC official API, JLCPCB Components OpenAPI, DigiKey Product Information v4; the unofficial LCSC product endpoint only behind an explicit opt-in. A source without credentials is "not checked", never "passed". Not supported: Mouser (forbids storing any response, so no evidence can exist), Nexar (24-hour storage cap, 100-part lifetime free tier), JLCPCB website endpoints (`robots.txt` disallows `/api`), datasheet parsing (not deterministic). A keyless jlcparts snapshot source is planned behind a spike.
- **Three layers of evidence.** Raw responses are stored byte-for-byte, content-addressed, in a gitignored local store. Extracted facts (value as the source wrote it, a JSON Pointer to it, the response hash) and verdicts go in a committed `docs/parts.verification.json`, with the manifest entry digest, the policy digest and the `asOf` date they were computed from. A source whose terms forbid disclosure commits verdicts and hashes only, no values.
- **Verdicts are a pure function** of facts, manifest entry, policy and `asOf`. `--offline` recomputes from the local store; `check` (still network-free) recomputes verdicts from the committed facts, reports a record whose entry changed since it was verified, and fails on a recorded CONFLICT or a record that does not recompute.
- **The export refuses a part with a current CONFLICT**, whatever the flags.
- **Network boundary** (implements add-part-research-tools D1 for this command only): one egress module, fixed per-source HTTPS host allowlist in code, no redirects, private addresses refused, time and size caps, per-source rate budgets, retries that never change a verdict, secrets only in env vars and scanned out of everything written.

## Capabilities

### New Capabilities

- `part-verification`: supplier lookups, fact extraction, verdicts, the evidence store, the verification record, offline recompute.

### Modified Capabilities

- `cli-surface`: `parts verify` and `parts evidence gc`.
- `safety-rails`: the scoped network boundary; `check` and `export` stay network-free.
- `supplier-bom-export`: a current CONFLICT refuses the export.

## Impact

- **Code**: new `src/research/net.ts` (egress), `src/research/evidence.ts` (store, index, pointer), `src/research/sources/{lcsc,jlcpcb,digikey,lcsc-web}.ts`, `src/research/maps/*.ts` (parameter mapping tables), `src/research/verify.ts` (lookup, extract, verdict), `src/research/record.ts` (record read/write/recompute); `src/commands/parts.ts`, `src/commands/check.ts`, `src/commands/export.ts`, `src/util/redact.ts`, `.gitignore` template.
- **Depends on** add-structured-part-specs groups 5–8 (comparator, registry rules, MPN keys, manufacturer table, canonical hash).
- **Relation to add-part-research-tools**: this change lands its D1 egress module and the secret-redaction part of D9; the agent research tools, datasheet cache and sourcing snapshots stay there. That change's tasks are amended to reference this module, so it is not implemented incidentally (AGENTS.md).
- **Unchanged contracts**: `check`, `export`, `parts check|render|import` stay LLM-free and network-free (AC-2.1); no LLM call anywhere in verification; no new runtime dependency.
- **Specs**: SPEC.md §3 CLI surface, §7 safety rails (a scoped network boundary for `parts verify`), new AC-23.x.
