---
release: minor
---

### Added

- `jig worker run` and `jig worker check`: vendor-neutral command-line interface for optional, isolated, one-shot subagent execution across configured host accounts (`workers:` in `dispatch.yaml` and `dispatch.local.yaml`), supporting read-only (`ro`), isolated worktree (`patch`) and single-brief direct (`inplace`) modes, default-branch `dispatch.allowed_providers` enforcement, secret-stripped environments and redaction, process-group timeout teardown, slot coordination with the dispatcher, automatic time-to-live run reaping and JSON Lines telemetry. **Consumer action:** none.
