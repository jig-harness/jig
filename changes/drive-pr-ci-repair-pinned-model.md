---
release: patch
---

### Fixed

- A dispatched drive on a provider account keeps the account's pinned model on CI-repair passes, instead of replacing it with the repository's `routing.subagents.ci_repair` alias (such as `sonnet`) or stopping with a routing error when `accounts[].context_window` is declared. `pass_usage.model` then records the model that actually ran, matching the launch's recorded model.
