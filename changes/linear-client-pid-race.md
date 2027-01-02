---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The Linear client tests no longer fail when the stand-in client's pid file
  exists before its pid is written: both tests poll for the pid until the
  deadline instead of reading the file once. **Consumer action:** none.
