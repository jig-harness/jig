---
release:
  harness: patch
---

### Fixed

- Worktree collection can finish when an inspected process exits before its mounts can be read. An unreadable process still blocks collection when its exit cannot be confirmed.
