---
release:
  hub: patch
---

### Fixed

- A Hub whose recovery log is a file no longer loses the end of that log when
  the disk reports a write error and the power fails during or after the next
  start. Such a Hub refused to start with `log-older`, `recovery-unsafe` or
  `log-invalid`, and without a synchronous copy nothing brought it back. Each
  start now writes the end of the log, and of its synchronous copy, to the disk
  again before it relies on them.
- A refusal of a damaged or replaced recovery log names `rebuild-log` as the
  way back when there is a synchronous copy.
