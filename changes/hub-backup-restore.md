---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The installed Hub can write a backup while it serves and restore one. `main.js backup` copies the committed state to a new file, after it has rehearsed the restore against the whole recovery log. `main.js restore` opens a copy as a backup: it replays the decisions the copy misses, advances the recovery epoch and starts the quarantine before any listener opens.

### Changed

- **Breaking:** The installed Hub refuses to start on a database that came from a backup, or whose origin is unclear, until `main.js restore` has opened it. The recovery log gains the table `recovery_run` and the routine `recovery_record_run`, and the Hub database moves to schema version 4. **Consumer action:** required at machine. Provision the recovery log again in a new PostgreSQL database with the SQL files and grants in the Hub's README, and provision a new Hub database for it.

### Fixed

- A command that the Hub refuses no longer moves the recovery log's fence or touches the database, so it cannot stop a Hub that is already serving.
