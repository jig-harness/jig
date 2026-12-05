---
release: patch
---

### Fixed

- A defect that stops a repository's dispatcher turn while it is still
  reading (the tracker, the forge, the launch claims, the runtime's
  sessions, Control's reads or the board) no longer replaces that
  repository's part of the line with what it had read so far. The line
  keeps the needs, queue and sessions of the tick that last read it whole,
  and `jig ask --waiting` and the dashboard name the repository as not read,
  with that reading's time, until a tick reads it whole again. A defect
  after the reads (the plan, the outcome log, `--apply`, the labels) still
  leaves what was read on the line. The tick strip counts a repository a
  defect stopped while reading as one the tick could not read.
