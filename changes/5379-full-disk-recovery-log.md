---
release:
  hub: patch
---

### Fixed

- **A disk that fills up while a Hub makes its recovery log no longer leaves a
  log that nothing opens (jig#5379).** `provision` could put an incomplete log or
  synchronous copy in place, and every later command refused it as `log-invalid`.
  `rebuild-log` could do the same with the log it makes from the copy. The file
  now gets its name only when it is whole on the disk, so making room and running
  the command again is enough. A log that an earlier release left incomplete is
  still refused, and nothing is removed.
  **Consumer action:** none.
