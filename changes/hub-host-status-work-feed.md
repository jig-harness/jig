---
release:
  hub: patch
---

### Fixed

- A Work feed that is following the Hub now refreshes a row when a host reports that its runner routes changed: a taken-over pull request's repair place, which the host's allowed routes give or take away, and an offered work's row, whose host's skipped runners and reason for placing no runner follow the new report. A repeated report, or one that changes only another repository's routes, leaves the row as it was.
