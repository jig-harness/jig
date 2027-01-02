---
release:
  harness: patch
---

### Fixed

- `jig gc` reports uncommitted changes or ignored local work even when a pending
  launch still keeps the worktree from collection.
