---
release: patch
---

### Fixed

- Closing a run tab when the process table cannot be read reports the failed
  read instead of saying the tab is busy, and leaves the tab and its record
  untouched.
