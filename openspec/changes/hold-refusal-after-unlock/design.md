# hold-refusal-after-unlock: Design

## Context

Every provider fixes the tool list for a whole reply. The OpenAI and Anthropic APIs take it per request. The Codex provider pins tool names in its output schema. The text protocol parses only the catalog it was given. So a reply that runs `propose_change` and `validate_change` cannot also call a tool that validation unlocks, and the loop has already handled this case twice:

- **#306, AC-3.22:** a gated call written in the reply is named to the model after the results, worded from the catalog as it stands after the reply.
- **#296, AC-3.23:** a `finish` in a reply whose other calls did not run is answered, not run.

Issue #606 is a third form of the same case. The model does not try the locked tool at all. It refuses because the tool is missing.

## Goals / Non-Goals

**Goals:**
- A run never ends on a refusal premised on a tool list the same reply has already changed.
- The model knows which tools are gated, so it does not plan a refusal around them in the first place.

**Non-Goals:**
- Advertising gated tools before validation. Invariant 1 (SPEC.md §1.3) keeps them structurally absent. Naming them in the prompt does not expose them.
- Holding back a `finish` with `done`. Its gates (ERC, DRC, drift, obligations, the stage contract) check what it claims, and a premature `done` is refused there.

## Decisions

- **Detect by the catalog, not by `validate_change`'s result text.** At each `finish` with `outcome: "refuse"`, the loop compares `availableTools(ctx)` with the list the reply was given. Any tool present now but not then means the refusal was written against an older list. This uses no new state, works for every provider, and also covers any future way a reply might widen the catalog.
- **Only when the refusal comes after the unlock.** The comparison runs when the loop reaches the `finish`. A `finish` placed before `validate_change` in the reply ends the run as before, and the calls after it are answered "not run".
- **Name the tools that appeared.** The result lists them, so the model's next reply sees both the result and the wider tool list. A refusal that still holds is accepted in that next reply, at the cost of one turn.
- **Prompt lists every gated tool by name.** The list mirrors the handlers flagged `requiresUnlock`. It is written out because the prompt is static text. A gated tool added later and left out of the prompt costs only a held-back refusal, not a stopped run.

## Risks / Trade-offs

- A refusal that is right on its own terms, for example one that cites a budget violation, still costs one turn when written in the same reply as an unlock. That is one turn spent, against a stopped `create` run that needs a human, and `finish` in that position is rare: two replies this month in the Codex session logs, both this bug.
