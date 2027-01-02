---
release:
  hub: patch
---

### Fixed

- The Hub checks whether a machine has room before reading a repository's
  managed base for automatic pickups, reads settings at most once a minute while
  a repository's settings are unreadable or an issue waits on a hold label other
  than `jig:hold`, skips reads for `jig:hold` regardless of letter case, and no
  longer wakes another pass when a base read updates only the reviewer-health
  observation time.
