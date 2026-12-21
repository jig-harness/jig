---
release: patch
---

### Fixed

- A Claude Code route, drive pass or default now names the model id that Jig's
  family list gives (`opus` runs `claude-opus-5-5`, `sonnet` runs
  `claude-sonnet-5-5`), never the alias. A Claude Code update that moves its
  own aliases to a newer model therefore no longer moves a route. A drive pass
  compares models however each is written (alias, id, dated id or `-latest`),
  so `--pass-model` names a different model only when it really is one. An
  Agent-tool delegation still takes the alias, the only form it accepts.
- Through a third-party provider Claude Code's own environment still decides:
  a family's `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` in the environment Jig
  launches it from is given instead of the id, and with a provider switch
  such as `CLAUDE_CODE_USE_BEDROCK` set the alias is passed as written, for
  the provider to resolve.
