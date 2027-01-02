---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The installed Hub keeps its recovery log in a SQLite file when the
  configuration names `recoveryLogPath`, so it needs no database server.
  `main.js provision` makes the file. It survives crashes, power cuts and a
  damaged or restored database, but not the loss of its disk. Never start a Hub
  from a snapshot of a whole disk or virtual machine, and run agents where they
  cannot open the file. The Hub's README lists each refusal and what to do after
  the log is lost. A log in PostgreSQL works as before: a configuration names
  either `recoveryLogPath` or the two connection files. No command moves an
  existing log.
