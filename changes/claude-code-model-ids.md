---
release: patch
---

### Changed

- Claude Code is given the model id its family names (`claude-opus-5-5` for
  `opus`, `claude-sonnet-5-5` for `sonnet`) rather than the family alias,
  so a Claude Code update cannot move a route to a model nobody measured.
  A pinned model id passes as written, Codex still receives ids, and a drive
  compares a pass model with a pass command's `--model` as models, so an
  alias, an id, a dated id or a `-latest` id naming the same model counts
  as one and different releases stay different. **Consumer action:** none.
