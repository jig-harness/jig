---
release:
  harness: patch
  hub: patch
---

### Fixed

- Taking a Hub backup while the Hub is writing no longer fails with a false
  `recovery-unsafe` alarm telling the operator to stop the Hub and restore.
  Rehearsal now re-reads a consistent cut across partitions before refusing,
  and transient contention or a concurrent restart ends as `hub-busy` instead
  of `recovery-unsafe`. Real database or recovery-log damage still refuses as
  `recovery-unsafe`.
- After a Hub restore, running dispatchers greet the Hub again on their own
  as soon as they observe the new recovery epoch, learn the new authority
  generation without a restart, stop pre-restore attempts cleanly without
  repeating work, and claim new work once the quarantine ends.
