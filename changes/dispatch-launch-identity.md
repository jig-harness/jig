---
release: patch
---

### Fixed

- The dispatcher reports and skips launch records whose stored identity
  disagrees with their database columns, catching accidental edits to either
  copy of those fields.
