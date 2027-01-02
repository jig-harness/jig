---
release:
  hub: minor
breaks_older_readers: true
---

### Fixed

- **A stop of the Hub waits only for the flushes that record its end
  (jig#5311).** It made 13 to 15 disk flushes, and on a slow disk `shutdownMs`
  could end it before the end of the run was recorded. Now it makes three or
  four, and the next start moves the write-ahead logs into their files. The end
  is written before the Hub waits for the disk, so a stop that meets its limit
  there still counts as clean, and a prepared Hub handover goes on without its
  six minutes of quarantine. **Consumer action:** required at instructions. If
  you copy `hub.sqlite` or `recovery-log.sqlite` of a stopped Hub by hand, copy
  the `-wal` file beside it too. `backup` needs no change. If you go back to an
  older release after a power failure during the last stop, its `start` can
  refuse the database as `restore-required`. Run its `restore` first, which
  keeps every decision.
