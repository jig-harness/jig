---
release:
  harness: patch
---

### Fixed

- Worktree garbage collection now keeps ignored links to tracked files named
  as unaccounted-for content when the target ends in `/` or `/.` and cannot
  resolve.
