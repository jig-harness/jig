---
release: minor
---

### Added

- Categories and flags in a label taxonomy can use `requires_one_of` to
  require at least one of several allowed labels. Any `requires` entries
  still apply. Upgrade filing hosts before adding the new key.

### Fixed

- SQLite's extended contention codes (`SQLITE_BUSY_RECOVERY` while another
  process recovers the database, among others) are retried as contention by
  forge pacing, budget admission and owner resolution, where only the base
  `SQLITE_BUSY` was: a concurrent open no longer skips a governed send's
  spacing, and a store's nonblocking write no longer throws out of the
  caller that is there to retry it.
