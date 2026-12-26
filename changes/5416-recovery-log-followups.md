### Fixed

- **`rebuild-log` after a full disk names the right next step (jig#5416).** When
  the disk filled up after the new log had its name, the second run said that
  another command had made the log. It now says that an earlier `rebuild-log`
  may have made it, and to run `provision`, then `restore`.
- **A new synchronous copy no longer holds an entry that the log can still
  lose.** `provision` with a new `recoveryCopyPath` now first checks that the end
  of the log is on the disk, and writes it again only when it is not. Before, a
  write error, a new copy and then a power cut ended in `log-behind-copy`.
- **A late error of an earlier try no longer ends a start that waits for
  PostgreSQL.** The start stopped waiting when the server refused the clean-up
  connection of a recovery log that was closed already.
- `provision --schema` leaves the database's files alone while a Hub serves. It
  wrote the end of the database's log again before it refused. No Hub can open
  the database while the command works on it.
  **Consumer action:** none.
