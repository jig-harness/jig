---
release:
  harness: patch
---

### Fixed

- Hub repair rounds see failed steps, failing tests and compiler or lint diagnostics before the end of the job log, even when passing output fills the log. Known credential shapes are masked before the log is cut.
