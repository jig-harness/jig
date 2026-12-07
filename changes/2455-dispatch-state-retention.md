---
release: minor
---

### Added

- `jig gc` has a machine kind, `dispatch-state`, that bounds the dispatcher's state database. A steward run's digest is cut once a newer run of the same repository replaced it and its own pass no longer runs: it keeps its backlog, remit and refused orders and, whole, each entry its own records name, and the run keeps when it ran, whether it submitted, its records and the SHA-256 and length of the whole digest. Cached pickup reads no tick has read or written for seven days are removed; entries from before use-time tracking begin their window when collection first finds them, and the delegated merge's journal is never removed by age. The file is compacted after removal and keeps a reclaim resource while free pages remain. `gc.disabled` turns the kind off; a machine with a dispatcher's state database keeps its gc job for it. Each table's retention is listed in [RECORDS.md](../plugin/RECORDS.md#how-long-the-dispatch-state-database-keeps-its-rows).

### Fixed

- The dispatcher's state database no longer grows without bound: on a busy host it reached half a gigabyte in three weeks, almost all of it steward digests and cached reads that were never removed, and slowed every reader of the file, the dispatch dashboard's snapshot included.
