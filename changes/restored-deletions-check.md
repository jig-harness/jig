---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The conflict resolution check now refuses a resolution that restores a line one
  side deleted relative to the merge base while the other side left it unchanged,
  inside or outside a conflict hunk, and names the file and the restored line.
  A recorded decision that keeps the line is reported as a note instead.
