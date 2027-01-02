---
release:
  hub: patch
---

### Fixed

- **A write error of the disk followed by a power failure no longer damages the
  Hub's SQLite database (jig#5401).** After a commit that the disk did not take,
  the next start moved that commit into the database although it was on no disk.
  A power failure at that moment could leave an index that misses a row, or a
  database that cannot be read. Each start, `restore` and upgrade now writes the
  database's write-ahead log to the disk again first, and refuses while the disk
  does. A start that another Hub's write error interrupts leaves the log alone too.
- `backup` checks the finished copy with SQLite's `integrity_check` and refuses
  a damaged database instead of copying the damage. This takes some
  seconds for each gigabyte.
  **Consumer action:** advised at machine. If a Hub ever paused with `storage-error`, take a backup
  now. If it is refused, follow "After the database is damaged" in the Hub's
  README, in its order: don't open the database with `sqlite3` to write before
  its log is on the disk again.
