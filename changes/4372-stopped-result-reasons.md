---
release:
  harness: minor
  hub: minor
---

### Added

- A draft pull request of the Hub begins with a line that says so when the
  issue's description changed after the attempt claimed it. An unchanged
  description gets no line. **Consumer action:** none.

### Fixed

- Work says why a finished result was not published: the issue was closed, got
  a hold label, lost its pickup label or was taken back from its assignee, Jig
  can no longer see it, or a read of it failed. It said only that the issue had
  changed. **Consumer action:** none.
