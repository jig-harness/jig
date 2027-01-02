---
release:
  harness: patch
---

### Fixed

- The audit's scoring checklist escapes a backslash that stands before a pipe
  in a probe's evidence. In plain cell text, Markdown readers dropped it, and
  some split the table row there.
