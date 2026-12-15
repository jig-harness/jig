---
release: minor
---

Drive-pass shims limit forwarding cycles, and systemd sessions gain configurable resource limits.

### Added

- `process.tasks_max` and `process.memory_max` in the dispatcher's machine file
  bound each session that runs as a systemd service. `tasks_max` is `8192`
  when the file names none ([CONFIGURATION.md](../plugin/CONFIGURATION.md)).

### Fixed

- A program ahead of a drive pass's guard shims on `PATH` that called the
  `git`, `gh`, `glab` or `hub` it had resolved, such as a test's stand-in,
  was handed its own call back by the shim: the two started processes until
  the host was out of memory. A shim now forwards only to what follows its own
  directory on `PATH`, and refuses a chain of shim calls that nests past its
  limit.
