# add-part-research-tools: Proposal

> **Status (2026-12-14):** amended by add-part-verification (PR #585) so the two plans agree: that change builds the egress module and the shared secret redaction, owns every part status and lifecycle verdict, and settles which supplier data may be committed. Amended here: D1, D3, D7, D8, D9, the tasks that build on them, and both delta specs. The rest predates the version 2 parts manifest (structured-part-selection, add-structured-part-specs) and still speaks of BOM.md rows; it needs a refresh against the manifest before implementation.

## Why

The agent currently designs from trained knowledge alone: it cannot look up a datasheet, confirm a part exists, or check availability, so every new part is guesswork flagged `UNVERIFIED` and constraint sources cite datasheets nobody fetched. Grounding part selection and constraint discovery in real, current data removes the biggest credibility gap in `create`/`do` output, and pulls forward the "sourceable becomes a checked constraint" item from the Phase 3 roadmap (SPEC.md §8).

## What Changes

- **New tool family: research tools**, available to the agent loop in `do` and `create` alongside file/KiCad/memory tools:
  - `web_search`: search for reference designs, app notes, and errata
  - `search_parts`: structured part search (MPN, parametrics, availability, pricing) via a supplier API (the sources add-part-verification supports; DigiKey by default)
  - `fetch_datasheet`: download a datasheet PDF and cache it in the repo under `.copperhead/datasheets/`, recorded with URL, retrieval date, and content hash so runs stay reproducible and auditable
- **BREAKING (spec-level): the "no network tools in Phase 1" safety rail (SPEC.md §7) is replaced** by a scoped network boundary: all network I/O goes through one egress module, `src/research/net.ts`, built by add-part-verification for `parts verify`; the research tools add a `research` profile to it, restricted to an allowlisted set of hosts, and every request is logged to the run transcript. `check` remains contractually LLM-free and network-free (AC-2.1 unchanged).
- **Sourceable becomes a checked constraint**: part search results (stock and price) land in `.copperhead/constraints.json` as cached snapshots with `source` and `retrieved` fields, committing values only at the level each source's terms allow (add-part-verification D10); `check` validates against the cached snapshot without touching the network and reports staleness. Lifecycle is not snapshotted here: the verification record (`docs/parts.verification.json`) is its only verdict.
- **Datasheet citations are checkable**: a claim cited to a cached datasheet section is checked mechanically (file, hash, section text). This change adds no part status: the only one is add-part-verification's VERIFIED / CONFLICT / UNCONFIRMED, whose record leaves room for datasheet citations as evidence later. The agent still never invents MPNs, and new parts stay flagged `UNVERIFIED` as today.
- **Fetched facts are cited, not pasted**: any constraint discovered from a fetched document must cite the cached artifact (path + section) in its `source` field, making the registry verifiable by a human without a network connection.

## Capabilities

### New Capabilities

- `part-research`: the research tool family (web search, part search, datasheet fetch/cache), the datasheet cache format, how fetched facts enter `constraints.json` with verifiable sources, and the sourceable-constraint snapshot rules.

### Modified Capabilities

- `safety-rails`: the path-sandboxing requirement's "no network tools exist in Phase 1" clause is replaced with the scoped network boundary (one egress module shared with `parts verify`, allowlisted hosts, per-request transcript logging, network-free `check` untouched); secret hygiene uses the rule set shared with add-part-verification. "No invented part numbers" is unchanged.

## Impact

- **Code**: new modules under `src/research/` (search client, datasheet fetcher/cache, a `research` profile in add-part-verification's `net.ts`, reuse of its `sources/`); `src/agent/tools.ts` gains the three tool schemas; transcript writer logs network requests; drift/`check` learns to read cached sourceability snapshots.
- **Config**: `.copperhead/config.json` gains a `research` block (enable flag, host allowlist, supplier API selection); supplier API keys join the env-var-only rule and the shared redaction rule set.
- **Repo layout**: `.copperhead/datasheets/` (committed cache) and its index; `.copperhead/runs/` transcripts gain a network-request log section.
- **Docs**: SPEC.md §7 safety rail rewritten, §8 roadmap item marked pulled-forward.
- **Dependencies**: add-part-verification (egress module, redaction, supplier sources); no new runtime beyond `fetch`.
- **Unchanged contracts**: `check`/`verify` stay LLM-free and network-free (AC-2.1); spec-gating of edit tools is unaffected; research tools are read-only and never mutate repo files outside the datasheet cache.
