---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A compatible subscription Claude Code CLI receives the catalog model ID
  for Jig's own pass and route defaults (`claude-sonnet-5-5` for `sonnet`),
  so a client update cannot move a route to a model nobody measured. A
  drive and `do-item determine_route` use the Claude executable's path or
  a bounded `--version` probe. An unidentified launcher keeps the family
  alias. The alias also stays when the environment or Claude Code settings
  select a custom endpoint, provider or model mapping, or when the settings
  cannot be read. An explicit provider model stays in place during automated
  CI repair, including when the settings leave the provider unknown. An
  alias and its catalog ID count as one selection on a compatible
  subscription route. A pinned model ID passes as written.
  When a route selects a model, `do-item determine_route` reports its
  subagent spelling in `delegation_model` alongside the CLI's `runtime_model`.
  Claude Code's Agent tool and subagent roles keep family aliases for open
  model fields. Codex still receives catalog IDs. **Consumer action:** none.
