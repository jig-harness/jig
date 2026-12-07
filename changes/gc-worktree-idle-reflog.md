---
release: patch
---

### Fixed

- A backdated Git committer identity can no longer make an active worktree eligible for collection. The idle guard uses the verified reflog write time and falls back to the worktree's own modification times when the reflog is empty.
