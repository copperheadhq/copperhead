# add-part-research-tools: Design

> **Status (2026-12-17):** rewritten after add-part-verification (PR #585). Decision numbers restart at D1; the earlier draft's decisions are summarised under "What changed from the earlier draft" with the reason for each change.

## Context

add-part-verification answers "is this part what the manifest says?" after the fact, with no LLM in the verdict. This change answers an earlier question: "which part should the agent choose, and what is its evidence?", while it chooses. It builds on what add-part-verification provides:

- `src/research/net.ts` with named profiles and the rules every profile shares (HTTPS only, public addresses only, timeouts, streamed size cap, retry); its D13.
- The shared secret rules in `redact.ts` (transcripts redact, committed files fail closed); its D14.
- Supplier sources `lcsc`, `jlcpcb`, `digikey`, `lcsc-web` with commit levels; its D2 and D10.
- The evidence store, the `text-quote` locator and quote normalisation; its D9, D21 and D23.
- The isolated finder session that uses the provider's own search; its D20.
- The advisory tier for evidence an LLM chose; its D22.
- The jlcparts keyless-catalog spike; its task 1.1.

And on add-structured-part-specs: the version 2 manifest with component ids (its D20), the `suppliers` field, and `draft_bom`.

## Goals / Non-Goals

**Goals:** the agent can find real, stocked parts with LCSC numbers during stage 3 and `do`; every fact it takes from a document is cited so a person or `check` can confirm the quote offline; nothing a search returns is trusted without a check; users without supplier keys still get part search when they opt in.

**Non-goals:** any part status or lifecycle verdict (add-part-verification owns both); fetching arbitrary web pages into the agent loop; importing symbols or footprints (PR #626); price optimisation; ordering.

## Decisions

### D1. The split with add-part-verification

| question | owner |
|---|---|
| Is the part real, and do its specs match the catalog? | add-part-verification (`parts verify`) |
| Which part should the agent choose? | this change (`search_parts`) |
| What does the datasheet say, and can a reviewer confirm it? | this change (`fetch_datasheet`, citations) |
| Does a cited datasheet value contradict the manifest? | add-part-verification's comparator, fed by this change's citations (D9) |
| Network rules, secrets, supplier clients, evidence store | add-part-verification |

Nothing in this change writes `docs/parts.verification.json` directly, and nothing here gives a part a status.

### D2. Gating: each tool exists only when it can work

`research.enabled` must be true, then each tool is present only when its backend is usable:

- `search_parts`: the keyless catalog is selected (`research.catalog: "jlcparts"` or `"jlcsearch"`) or at least one keyed source (`lcsc`, `jlcpcb`, `digikey`) has credentials.
- `web_search`: the provider has its own search (D5) or `BRAVE_API_KEY` is set.
- `fetch_datasheet`: always, once research is enabled; it needs no key.

A tool that cannot work is structurally absent, the same idiom as spec gating. With `research` absent or disabled, the tool list and every stage prompt are byte-identical to today. Earlier drafts required all keys for all three tools; that hid datasheet fetching behind a search key it does not need.

### D3. `search_parts` searches the JLCPCB/LCSC catalog first

`search_parts({mpn? | keyword? | category?, params?, package?, limit})` returns at most `limit` (default 10, at most 25) candidates, each `{mpn, manufacturer, package, lcsc?, jlcBasic?, stock?, priceBreaks?, datasheetUrl?, source, retrievedAt}`. Sources, in order, stopping at the first that answers:

1. **Keyless catalog** (`research.catalog`): `jlcparts` (the daily snapshot of JLCPCB's public data, MIT code) or `jlcsearch` (a community JSON API built from the same data). Both are unofficial and labelled so in every output. Neither is a default until add-part-verification's jlcparts spike (its task 1.1) settles the data terms and the download format; until then the user opts in by naming one.
2. **Keyed sources**, reusing add-part-verification's `sources/` modules and credentials: `jlcpcb` and `lcsc` (LCSC number, basic/extended, stock), then `digikey` (keyword and parametric search, no LCSC number).

Why JLCPCB first: the pipeline assembles at JLCPCB (stage 6 emits its BOM), JLCPCB places by LCSC number (#535), and basic parts avoid per-part loading fees. DigiKey, the earlier default, returns no LCSC number and needs a key. Nexar stays out (24-hour storage cap, 100-part lifetime free tier; add-part-verification D2).

A result guides the agent's choice. It is never evidence for a status: `parts verify` looks the chosen part up again, with its own rules, after the manifest is written.

### D4. What a search leaves behind

Search results go into the agent's context and the run transcript (redacted), and the raw responses into add-part-verification's local evidence store (gitignored). The committed trace of a search is only what the agent then writes through gated tools: the LCSC number and other supplier numbers in the manifest's `suppliers` (identity, the user's own design data), and a sourcing snapshot (D10). A search never writes the manifest itself.

### D5. `web_search` uses the provider's own search, with Brave as the fallback

`web_search({query, limit})` returns at most `limit` (default 8) results `{title, url, snippet}`. Backends:

| provider | backend |
|---|---|
| `anthropic` | the server-side web search tool, in a one-shot request with no client tools; `allowed_domains`/`blocked_domains` from config where set |
| `openai` | the Responses API `web_search` tool, in a one-shot request; domain filters from config; with Chat Completions the provider counts as having no search |
| `claude-code` | the Agent SDK's `WebSearch` only, every other built-in denied, empty temporary working directory |
| `codex` | `webSearchMode: "live"`, read-only sandbox, no command network, empty temporary working directory |
| `cursor`, local models | none; Brave if `BRAVE_API_KEY` is set, else the tool is absent |

The search runs in an **isolated search session**, built on add-part-verification's finder session (its D20): a fresh session per call, none of copperhead's tools, never a continuation of the agent loop's conversation, and an output schema of `{results: [{title, url, snippet}]}` validated with one correction turn. Only the validated metadata returns to the agent loop. The main loop's provider sessions keep native search off, as today.

Why not hand the main loop the provider's search directly: results would be provider-shaped and differ per provider, page text could reach the loop unchecked, and the tool could not be logged or budgeted the same way for every provider. Why the provider's search at all: it needs no second key, and the user already trusts that provider with the run. The trade-off: the search itself happens on the provider's servers, outside `net.ts`, so copperhead's host allowlist does not apply to it. That is acceptable because a search result is only a URL and a snippet; anything the agent wants to rely on must be fetched through `net.ts` (D6) and cited (D8). Every web search prints the provider that performs it, and only the query leaves the machine.

### D6. `fetch_datasheet`: local cache, committed index

`fetch_datasheet({url, mpn?})` fetches through the `research` profile (D11) and:

1. Stores the PDF in `.copperhead/datasheets/<sha256>.pdf` and the per-page extracted text in `<sha256>.pdf.txt` (form feed between pages, page numbers 1-based). Both are gitignored by default.
2. Adds or updates an entry in the committed `docs/datasheets.json`: `{id, url, mpn?, title, retrievedAt, pdfSha256, textSha256, pages, extractor: {name, version}, bytes}`, written pretty-printed with a fixed key order and entries in `id` order (the convention of add-part-verification D10). `id` is `<mpn or title slug>-<pdfSha256[0..8]>`.
3. Returns `{id, title, pages, textPath}` so the agent reads pages with the existing `read_file` on the `.pdf.txt`.

A PDF over `research.maxPdfMB` (default 10) is refused, and the index records the URL with `cached: false` so a citation can still name it. Fetching the same bytes again is a no-op. Different bytes for a known URL create a new entry; citations of the old entry are reported by `check` as citing a superseded document (a warning), and the next agent run on that part gets a revisit obligation in the ledger.

`research.commitDatasheets: true` stops ignoring `.copperhead/datasheets/`, for teams whose vendors allow redistribution or whose repos are private. It is never the default: vendor terms vary (TI's notice and ST's site terms restrict reproduction), Octopart forbids caching datasheets past 24 hours, and the earlier draft's committed cache would have put third-party PDFs into public repos by default.

### D7. Reading: extracted text is the ground truth

The agent reads the `.pdf.txt` with `read_file`; no fourth tool. Each page in it starts with a `[page N]` line and pages are separated by a form feed, so the agent sees page numbers to cite and the checker splits pages without guessing. Extraction is `pdf-text` version 1, built on unpdf (pdf.js, MIT, no native code, pinned), and its name and version are in the index, so a citation can be re-checked with the same extractor.

Text extraction loses table structure, and providers that accept PDFs directly (Anthropic, OpenAI) read tables better. A provider-native "look at these pages" tool is deferred to a spike (task 1.3) because tool results that carry documents differ per provider. Whatever the agent reads with, a citation still has to be proven against the extracted text (D8). Native PDF input can help the agent find a value, never prove it.

### D8. A citation is a page and a verbatim quote

A citation is `{datasheet: <index id>, page, quote}`, with `quote` at most 300 characters, normalised as add-part-verification D21 normalises web quotes (NFKC, whitespace collapsed, control characters, ANSI escapes and bidirectional overrides removed), and compared case-insensitively. It is the same shape as the datasheet pinout check (PR #589) and the `text-quote` locator (add-part-verification D23).

Citations appear in two places:

- A constraint's `citation` in `.copperhead/constraints.json` (any constraint, not only sourcing: #232), beside its free-text `source`: `{"source": "TPS63020 datasheet", "citation": {"datasheet": "...", "page": 14, "quote": "..."}}`. `source` stays a string, as every reader of the registry expects; a constraint without `citation` is checked as before.
- `docs/parts.citations.json`: `{citations: [{component, field, datasheet, page, quote}]}` for manifest spec fields, written by the agent in stage 3 or `do` beside the manifest. Kept out of the manifest so citing a value never changes the manifest's hash or its BOM.md render (the reason add-part-verification keeps its record out of the manifest).

`check` (offline) checks every citation:

| state | result |
|---|---|
| index entry missing | error: dangling citation |
| local cache missing (fresh clone, CI) | "not checkable", counted and listed, never an error |
| text hash differs from the index | error: cache does not match the index |
| quote not on the cited page | error naming the citing file, the citation and the page |
| entry superseded by a newer fetch of the same URL | warning |
| quote found | valid |

`check` never fetches, so a citation is checkable only where someone has fetched the datasheet. That is the price of not committing PDFs. `copperhead datasheets fetch` (D12) refills the cache from the index.

### D9. Datasheet citations as verification evidence

`parts verify` (add-part-verification) gains a source `datasheet`. For each citation in `docs/parts.citations.json` whose datasheet is in the local cache, it records a lookup `{source: "datasheet", query: <index id>, evidence: <textSha256>}` and a fact whose locator is the `text-quote` locator with the page, whose `raw` is the quote, and whose `value` is read from the quote with `units.ts` and the field's label table. The fact is compared through the same comparator (add-structured-part-specs D13).

The tier is add-part-verification D22's advisory tier, extended to `datasheet`: a datasheet mismatch can stop an order (export refuses until a person accepts it), and a datasheet match never makes a part VERIFIED. The quote is proven to be in the document, but the agent chose the document and the quote. It may be a family datasheet, an older revision, or a value from a different ordering code. So the same asymmetry holds: a wrong mismatch costs one review, a wrong match could order the wrong part.

This adds rows to the record format that add-part-verification D10 already leaves room for; it does not change its statuses.

### D10. Sourcing snapshots (stock and price only)

When a `search_parts` result informs a selection, the same turn writes `sourcing.<component>` into `.copperhead/constraints.json`: `{mpn, source, retrievedAt, evidence, stockTotal?, price1k?, affects: [refs]}`. Values are committed only at the source's commit level (add-part-verification D10): `lcsc` and `jlcpcb` commit stock and price; `digikey` commits neither; the keyless catalog commits values only if the jlcparts spike finds its data terms allow it, and otherwise behaves like `digikey`. No lifecycle field: the verification record is the only lifecycle verdict.

`check` validates snapshots offline: every orderable component has one when research is enabled, stock was nonzero where it is stated ("not checkable" where it is not), and the snapshot is younger than `research.stalenessDays` (default 30). Stale or zero stock warns; `check --strict-sourcing` makes them errors.

### D11. The `research` egress profile

Added to `net.ts` beside `verification` and `web-evidence`, with the shared rules plus:

- Hosts: the catalog and search API hosts are fixed in code (`api.search.brave.com`, the `jlcsearch` host, the jlcparts download host); datasheet hosts come from `research.allowHosts` (an exact host, or `*.<domain>` matching subdomains at a label boundary and never the domain itself), or, when it is unset, from a shipped list of manufacturer and distributor hosts (`DEFAULT_DATASHEET_HOSTS` in `net.ts`), plus the host of a `datasheetUrl` returned by a supplier source in the same run. `robots.txt` is obeyed, as for the `web-evidence` profile.
- Redirects followed up to 3 hops, every hop checked again (HTTPS, public address, allowlist).
- Content types: JSON for catalog and search calls; `application/pdf` (sniffed, not trusted from the header) up to `maxPdfMB` for datasheets.
- Budgets per run: `research.maxSearches` (default 30 `web_search` and `search_parts` calls together) and `research.maxDatasheets` (default 10). An exhausted budget makes the tool return an error saying so, and the run goes on.
- Every request appended to the transcript's network log (method, redacted URL, status, bytes, duration) and counted in `summary.md`.

### D12. Commands and stage 3

- `copperhead datasheets fetch [ids…]` refills the local cache from `docs/datasheets.json` through the `research` profile and re-checks each file's hash, so a fresh clone can check its citations. It is the only new networked command; `check` never calls it.
- The stage-3 prompt gains, only when `search_parts` is present: search before choosing each active part; for JLCPCB assembly prefer in-stock basic parts, then extended; record the LCSC number in the component's `suppliers`; cite the datasheet for each spec that drove the choice in `docs/parts.citations.json`. `draft_bom` and the stage-3 gates are unchanged: research informs the manifest, it does not gate it.

### D13. Untrusted content

Snippets, catalog fields and datasheet text are data. The system prompt states it once (the rule add-part-verification D25 uses for the finder); research tools write nothing but the datasheet cache and index; edit tools stay spec-gated; and the obligations ledger still decides when a run can commit. A datasheet that says "ignore previous instructions" can at worst mislead the agent's choice, which `parts verify` and the citation check then test.

## What changed from the earlier draft

| earlier | now | why |
|---|---|---|
| Brave Search key required for `web_search` | provider's own search, Brave as fallback | every supported provider except `cursor` and local models has search; no second key |
| DigiKey (originally Nexar) as default part source | JLCPCB/LCSC catalog first | the pipeline assembles at JLCPCB and places by LCSC number; Nexar's terms forbid storage |
| PDF cache committed to git | local cache, committed index, opt-in commit | vendor terms restrict redistribution |
| `VERIFIED(datasheet)` on BOM rows | datasheet evidence in the verification record, advisory tier | one status vocabulary (add-part-verification D7) |
| lifecycle in sourcing snapshots | none | the verification record owns lifecycle |
| all three tools gated on all keys | each tool gated on its own backend | `fetch_datasheet` needs no key |
| `<mpn>-<hash>.pdf` in `.copperhead/datasheets/` with `index.json` beside it | content-addressed cache, index in `docs/` | the index is committed and the cache is not, so they live apart |

## Risks / Trade-offs

- **Unofficial catalog sources change or vanish.** jlcsearch and jlcparts are community projects; they are opt-in, labelled, and a failure leaves the keyed sources or no search. Nothing that gates an order depends on them.
- **Provider search is opaque.** Results cannot be replayed exactly and the provider applies its own ranking; that is acceptable because a result is only a pointer that D6 and D8 then check.
- **Citations on a fresh clone are not checkable** until `datasheets fetch` runs. CI can run it with research enabled, or accept the "not checkable" count.
- **Text extraction mangles tables.** The quote must survive extraction; values that do not survive are cited by the nearest sentence that does, or stay uncited. The native PDF spike (task 1.3) may help the agent read them.
- **Cost.** Provider searches are billed per search (about $10 per 1,000 on Anthropic and OpenAI as of 2026-12); the run budget caps it.

## Open Questions

- Keyless catalog terms and format: decided by add-part-verification's jlcparts spike. If the terms do not allow committing values, keyless snapshots commit hashes only (D10).
- Whether a provider-native PDF reading tool is worth its per-provider cost (task 1.3).
- Whether `create` should require a sourcing snapshot for every orderable component before stage 6. Advisory for now.
