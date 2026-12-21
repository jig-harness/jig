---
release: patch
---

### Fixed

- `work-batch` no longer holds an issue back as `unknown-context-label` when
  its context label is one the label taxonomy (`issue_tracker.taxonomy`)
  lists in a category, even though no agent route and no catalog area names
  it. A context label the taxonomy does not list is still held back, and a
  taxonomy label still names no area, so it adds no shared-area score.
