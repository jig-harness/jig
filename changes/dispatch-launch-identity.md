---
release: patch
---

### Fixed

- The dispatcher reports and skips launch records whose stored identity
  disagrees with their database columns, catching accidental edits to either
  copy of those fields. The launch report still reads such a record whose
  indexed creation time was edited out of its window, and the dispatcher
  keeps counting a pickup as a possible successor of another after its
  indexed identity is edited, whether the edit came before or after the
  upgrade and however often the record is rewritten.
