---
release:
  hub: patch
---

### Fixed

- **`rebuild-log` no longer makes a recovery log from a damaged synchronous copy
  (jig#5435).** Only a Hub with `recoveryCopyPath` was affected. The command
  looked at the copy's SQLite structure alone, so an entry, payload or piece of
  evidence that no longer fits its digest went into the new log. A row of another
  instance ended in a circle of refusals. It now refuses such a copy and makes no
  log.
- **A start says so when the step it names can lose something it can see.** When
  the log and its copy do not fit, it now checks both. If the log is whole and
  holds all that the copy tells of, it says how to make the copy again, also when
  the copy only lost a row or was put back. If the copy is whole and holds all that
  the log tells of, it names `rebuild-log`. When one file is whole but lacks
  something, as after a power cut and a damaged disk, it names the way from that
  file and what it can lose. Only when neither is whole does it say that neither
  can be made again from the other. It used to suggest `rebuild-log` in all these
  cases. **Consumer action:** none.
