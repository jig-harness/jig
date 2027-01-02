---
release:
  harness: patch
---

### Fixed

- Opening a branch whose Orca worktree is listed past Orca's first 200 rows now asks for every row and reattaches to that worktree instead of treating it as hidden and detaching it or creating a second workspace. A truncated Orca listing is refused before anything is detached.
