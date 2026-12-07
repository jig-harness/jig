---
release: patch
---

### Fixed

- Git maintenance can rewrite a worktree's reflog without extending the time Jig keeps the worktree. The idle guard uses the last recorded move of HEAD and falls back to the worktree's own modification times when the reflog is empty.
