---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The installed Hub can keep a synchronous copy of its recovery log in a
  second SQLite file when the configuration names `recoveryCopyPath`, on
  another disk. Each append, erasure and fence move reaches the copy before
  the Hub acknowledges it, and a copy that cannot be written stops the Hub.
  A start refuses a log that is behind its copy and brings a copy that misses
  only the last entries up to date. The Hub warns when both files share a
  file system, and `rebuild-log` makes a lost log again from the copy under
  a new recovery epoch. The copy must not be part of the same snapshot as
  the log.
