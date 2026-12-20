### Added

- The installed Hub can write a backup while it serves and restore one. `main.js backup` copies the committed state to a new file. `main.js restore` opens a copy as a backup: it replays the decisions the copy misses, advances the recovery epoch and starts the quarantine before any listener opens.

### Changed

- **Breaking:** The installed Hub refuses to start on a database that came from a backup, or whose origin is unclear, until `main.js restore` has opened it. The recovery log gains the table `recovery_database` and the routine `recovery_record_database`. **Consumer action:** required at machine. On an existing recovery log, run the statements for these two objects from the Hub's SQL files, then repeat the operator grants.

### Fixed

- A start that the Hub refuses no longer moves the recovery log's fence, so it cannot stop a Hub that is already serving.
