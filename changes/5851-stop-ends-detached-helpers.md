---
release:
  harness: patch
  plugin: patch
---

### Fixed

- On Linux, stopping a `drive-pr` drive in the middle of a pass now also ends
  what the pass started in a session of its own, such as a background service,
  before the drive gives up its locks. The same holds when another driver takes
  one of its locks. Before, such a process went on in the working tree, and the
  next drive started beside it without a warning. A stop now takes a few seconds
  longer when such a process is slow to end. When the driver cannot read a
  process of the same user that began after the pass, such as an `ssh-agent`, it
  keeps the locks. `drives --stop` then names that process, and the next start
  refuses until it has ended or can be ruled out.
  **Consumer action:** none.
