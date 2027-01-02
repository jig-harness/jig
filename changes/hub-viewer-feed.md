---
release:
  hub: minor
---

### Added

- The running Hub serves the feeds of the Work and Merge views. A viewer takes a
  snapshot of the open issues and pull requests in its repositories and then
  hears of each change within a held request, for both views in one step.
  `jig hub snapshot` and `jig hub watch` work against it. A grant that changes
  ends the feed at once, and nothing outside the grant shows in it. No part of
  the Hub records merge readiness yet. Until one does, an open pull request
  that is not being worked on shows as `checking` or `blocked`.
