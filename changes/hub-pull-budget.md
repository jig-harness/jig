---
release:
  hub: patch
---

### Fixed

- The Hub reads several managed pull requests in one GitHub query and reuses
  verified file comparisons for unchanged commits. Its journal reports a
  spent source budget and the time when requests can resume.
