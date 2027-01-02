---
release:
  hub: patch
---

### Fixed

- **A power failure during the very first start of a Hub leaves a store that can
  be repaired (jig#5344).** When the power failed, or the process ended, while
  `provision` made the database or the first start opened it, every command
  could refuse the store as `storage-unavailable` from then on. `provision` now
  puts a new database in place only when it is whole, so running it again is
  enough. A store that an earlier release left half made is refused as
  `unfinished-first-start`, with its two files and what to do with them.
  A store that shows any sign of a Hub that served is still refused as before.
  **Consumer action:** none.
