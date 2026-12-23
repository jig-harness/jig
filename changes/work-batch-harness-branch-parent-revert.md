---
release: patch
---

### Fixed

- A batch keeps a working branch the harness created only when the issue key
  the branch names is one of the batch's `Closes` rows. It checks the branch
  with `work-batch branch-check`, then switches to the planned branch or stops
  and says why, so a merge no longer closes an issue the batch did not include.
- When a merge closes a parent while its sub-issues are still open, the
  parent-status decision returns `reopen_parent` and the batch's after-merge
  step moves it back to `in_progress` with a comment, instead of leaving it
  completed ahead of its sub-issues.
