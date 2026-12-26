### Fixed

- **`rebuild-log` no longer makes a recovery log from a damaged synchronous copy
  (jig#5435).** Only a Hub with `recoveryCopyPath` was affected. The command
  looked at the copy's SQLite structure alone, so an entry, payload or piece of
  evidence that no longer fits its digest went into the new log. It now refuses
  such a copy and makes no log.
- A start finds the same damage in the copy. Beside a whole log it says how to
  make the copy again. When the log is damaged too, or misses changes that the
  copy counts, it says that neither file can be made again from the other. It
  used to suggest `rebuild-log` with the damaged copy.
  **Consumer action:** none.
