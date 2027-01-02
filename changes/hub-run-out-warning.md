---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The hub logs a warning before the disk with its own files is full, and before an account that its machines use runs out ahead of its reset. It keeps readings of both for 21 days and forecasts an earliest and a latest time. `runOutWarning` in the hub's configuration sets how many hours ahead it warns: by default 24 for the disk and 6 for an account. **Consumer action:** none.
