---
release: patch
---

### Fixed

- A Claude Code review pass keeps the command's model spelling, including
  aliases and dated snapshots, unless `--pass-model` overrides the choice.
  Claude Code provider pins stay in place during automated CI repair. The
  Agent tool receives the configured family alias for an open model field, and
  compatible command-line launches can use an explicit model ID.
  **Consumer action:** none.
