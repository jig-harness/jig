---
release:
  plugin: patch
  harness: patch
---

### Fixed

- drive-pr's scripts refuse a worktree where a multi-commit cherry-pick or
  revert still has commits to apply after a stop was concluded with a bare
  `git commit`. The refusals of `round-plan.ts`, `finish-round.ts`,
  `base-sync.ts` and `announce-merge-ready.ts`, and the driver's final-worktree
  checks and stop report, name the commands that conclude or abort an open
  cherry-pick, revert, rebase or `git am`: for this operation,
  `git cherry-pick --continue` / `git revert --continue` (or `--abort`).
