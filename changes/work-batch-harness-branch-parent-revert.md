---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A batch keeps its working branch only when every issue key the branch names
  is one of the batch's `Closes` rows. It checks with `work-batch branch-check`
  before the first commit, after every trim and before opening the pull
  request, then switches to the planned branch or stops and says why, so a
  merge no longer closes an issue the batch did not include.
- When a merge closes a parent while its sub-issues are still open, the
  parent-status decision returns `reopen_parent` and the batch's after-merge
  step moves it back to `in_progress` with a comment, instead of leaving it
  completed ahead of its sub-issues. A parent whose state cannot be read fails
  the listing instead of being passed over.
- The follow-up reports a Linear issue completed since the merge as ambiguous,
  for a person to settle, when only the branch name could have closed it.
  It no longer comments that such an issue keeps its state.
