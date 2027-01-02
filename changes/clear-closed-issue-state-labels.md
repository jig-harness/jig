---
release:
  plugin: patch
  harness: patch
  hub: patch
---

### Fixed

- **Post-merge follow-ups clear leftover GitHub workflow state labels from closed issues.** The hosted publisher clears labels such as `state:in-progress` on issues it closes and on issues GitHub closed at merge. The Hub checks the removal against the managed branch's policy and protects hold and pickup labels. In GitHub Issues label mode, `/jig:followup` also clears state labels from issues already closed as done, preserving their closure. **Consumer action:** none.
