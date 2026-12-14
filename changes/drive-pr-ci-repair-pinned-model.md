---
release: patch
---

### Fixed

- A dispatched drive on a provider account whose harness cannot name a model on that provider (Claude Code, Codex) keeps the model its pass command names on CI-repair passes, instead of replacing it with the repository's `routing.subagents.ci_repair` alias (such as `sonnet`) or stopping with a routing error when `accounts[].context_window` is declared. The pass command therefore keeps the model the launch requested; `pass_usage.model` records the model the session's transcript reports, which a provider may name differently.
