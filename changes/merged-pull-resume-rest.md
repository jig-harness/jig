---
release:
  hub: patch
---

### Changed

- When a hosted Hub's pull request was merged and its issue is still open, Work
  now says that the rest of the issue is still open, and the issue stays on the
  dashboard after the merge's follow-up is done. A person who may operate the
  work can grant one more attempt with "Resume the rest" or `jig hub work
  retry`, once the follow-up is done or was left to a person. The attempt starts
  by a dispatch or by the pickup label. Before, such an issue could never be
  started again. Service tokens cannot grant it, and nothing starts it by
  itself.

### Fixed

- A hosted Hub shows an attempt that failed after an earlier pull request of the
  same issue had ended. Before, the earlier pull request hid the failure from
  Work and the Inbox.
