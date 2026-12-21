---
release: patch
---

### Fixed

- drive-pr's scripts refuse a worktree where a multi-commit cherry-pick or
  revert still has commits to apply after a stop was concluded with a bare
  `git commit`. Before, they read that tree as clean. The refusal names
  `git cherry-pick --continue` / `git revert --continue` (or `--abort`), and
  each refusal for an open operation now names the commands that conclude or
  abort that operation.
