---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `/jig:descar` no longer stops because another open pull request changes more
  than 100 files: `open-pr-docs` reads that pull request's full file list page
  by page. A list GitHub cannot complete (it stops at 3,000 files) still stops
  the pass, and the message says what to do. So does a pull request that
  changes, or whose base branch moves, while its list is read. Where GitHub
  refuses to show the base branch (no Contents read), the pass goes on and
  says that the base could not be checked and which right allows it.
