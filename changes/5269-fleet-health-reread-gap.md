---
release:
  harness: patch
---

### Fixed

- The fleet-health report of `drive-pr` now names the read that the shared
  REST budget's floor stopped. A refused closing re-read of the pull request
  list was reported as deeper pull requests not being read; it now has its own
  sentence, which says that pull requests updated during the listing may be
  missing or out of date. When the floor stops both the walk and the re-read,
  the report names both.
