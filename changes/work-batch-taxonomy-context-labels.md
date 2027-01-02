---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `work-batch` recognizes context labels listed in a category of the label
  taxonomy (`issue_tracker.taxonomy`), including when a label shares a prefix
  with an area route. An issue whose context labels are all absent from the
  taxonomy, agent routing, and the change-area catalog is still held back
  as `unknown-context-label`. A label declared only in the taxonomy adds
  no shared-area score.
