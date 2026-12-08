---
release: patch
---

### Fixed

- A backdated Git committer identity can no longer make an active worktree eligible for collection. The idle guard uses the verified reflog write time and counts the empty reflog's own write time beside the worktree's modification times when the reflog has no entries.
