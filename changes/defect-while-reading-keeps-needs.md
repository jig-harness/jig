---
release: patch
---

### Fixed

- A defect that stops a repository's dispatcher turn after it opened the
  repository but before the plan built its needs (while reading the tracker,
  the forge, the launch claims, the runtime's sessions, Control's reads or
  the board, in `--apply`'s work on the ledgers before the plan, or in the
  plan itself, its release needs included) no longer replaces that
  repository's part of the line with what the turn had so far. The line
  keeps the needs, queue and sessions of the tick that last read and planned
  it, and `jig ask --waiting` and the dashboard name the repository as not
  read, with that reading's time, until a tick reads it whole again. A
  defect after the plan (the outcome log, `--apply`'s stages, the labels)
  still leaves what was read and planned on the line. The tick strip counts
  a repository a defect stopped before its plan as one the tick could not
  read. The line a tick writes first, with no earlier line to keep a part
  from, holds none of such a report's partial part: no need, queue entry,
  session or Ready card of the stopped turn is published, and the repository
  is named as not read with no reading's time.
