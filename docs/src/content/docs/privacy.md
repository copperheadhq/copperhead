---
title: Privacy policy
description: What copperhead collects, what leaves your machine and where it goes, what it stores, and how to reach us.
---

_Last updated: 30 December 2026._

This policy covers the copperhead command-line tool, its MCP server (`copperhead mcp`), and the copperhead plugin for Claude Code. They are free, open-source software under the Apache-2.0 license, and they run entirely on your own computer. Copperhead does not operate a hosted service.

## What copperhead collects

Nothing. Copperhead has no telemetry, no analytics, no crash reporting, and no account. We, the copperhead maintainers, receive no data about you, your projects, or how you use the tool.

## What leaves your machine

Copperhead makes network requests in two cases only.

**Model calls.** Some commands use a model: `copperhead do`, `copperhead sync` when it resolves drift, `copperhead create`, `copperhead demo` when it runs the pipeline, `copperhead review`, `copperhead skill run`, and the interactive `copperhead` session. Over MCP, `copperhead_do` and `copperhead_sync_resolve` use one too. Those commands send content to the model provider you chose:

- your request
- the design content the run works with: excerpts of your schematic and board files, your docs, and the results of checks

The provider you choose can be any of these:

- Anthropic (`api.anthropic.com`)
- OpenAI (`api.openai.com`)
- an OpenAI-compatible endpoint you configured
- the provider behind the Claude Code, Codex, or Cursor CLI, when you select one of those as the model

**Rate-limit failover.** If you export both `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`, and the one your run uses rate-limits it, copperhead fails over to the other provider and resends the run's conversation there. To keep a run on one provider, export only that provider's key. An OpenAI-compatible endpoint and the Claude Code, Codex and Cursor CLIs never fail over.

Each API key goes only to its own provider. Each provider's own terms and privacy policy govern what it does with the content. `copperhead check`, `copperhead explain`, `copperhead doctor`, `copperhead init`, and over MCP `copperhead_check`, `copperhead_sync`, `copperhead_doctor`, and `copperhead_init` make no network request at all.

**Installing copperhead.** Installing copperhead, or running it through `npx` as the Claude Code plugin does, downloads the `copperhead` package and its dependencies from the public npm registry (`registry.npmjs.org`). The npm registry's own terms apply to that download.

Copperhead runs other programs on your machine:

- `kicad-cli`
- `git`
- the OpenSpec CLI
- optionally, the Freerouting autorouter, which copperhead starts with its telemetry and analytics turned off
- for `copperhead review` only, the separately installed `copperhead-tools` program

These run locally. Copperhead sends nothing to them over a network.

## What is stored

Everything copperhead writes stays inside your project folder, under your control:

- **Your design files and docs**, which copperhead edits when you ask it to, and the git commits it makes for those changes.
- **Run transcripts** under `.copperhead/runs/`: what each model run sent and received, with API keys redacted at write time. This folder is git-ignored, so it is not committed or pushed.
- **A model response cache** under `.copperhead/llm-cache/`. A retried run replays responses it already paid for instead of calling the model again. It is git-ignored. Turn it off with `"llmCache": false` in `.copperhead/config.json`.
- **A KiCad result cache** under `.copperhead/cache/`.

API keys are read from environment variables and are never written to a file. When you enter a key in the Claude Code plugin's settings, Claude Code stores it in its own credential store and passes it to copperhead as an environment variable.

Copperhead keeps no copy of anything outside your project. Delete the `.copperhead/` folder at any time to remove its transcripts and caches.

## Sharing

We do not receive, sell, or share your data, because we do not receive it. The only third parties that see your content are the model provider you choose, and only for the commands listed above, and the npm registry when you download the package.

## Children

Copperhead is a developer tool and is not directed at children.

## Changes to this policy

Changes to this policy are made in the open, in the [copperhead repository](https://github.com/copperheadhq/copperhead/commits/main/docs/src/content/docs/privacy.md), and take effect with the release that ships them.

## Contact

Questions about this policy or about privacy in copperhead:

- open an issue at <https://github.com/copperheadhq/copperhead/issues>
- or email <animeshchouhan@outlook.com> with `[copperhead privacy]` in the subject

To report a security problem, follow the [security policy](https://github.com/copperheadhq/copperhead/blob/main/.github/SECURITY.md) instead.
