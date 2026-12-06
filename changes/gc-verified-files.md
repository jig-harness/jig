---
release: minor
---

### Added

- Worktree garbage collection can [verify the contents of individual ignored files](../plugin/gc/README.md#content-verifiers) before considering them regenerable. Reports show the check's outcome, and a failed check or a change to the checked file keeps the worktree.
