---
release:
  harness: patch
---

### Fixed

- `jig gc` describes a worktree held by an open pull request as a branch only
  when it is on one. A detached worktree now reports that the detached HEAD
  has an open pull request, followed by the existing provenance naming the
  pull request and whether the drive record or the forge supplied it.
