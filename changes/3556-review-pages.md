---
release:
  hub: minor
---

### Added

- The Hub records the review of a pull request as it happens: new comments
  and open threads for each round, so the chart of a pull request's rounds
  shows real counts. It takes them from the request that already reads the pull
  request, without a further one, and counts a comment on the commit it was
  written on. What the Hub could not read whole stays unread instead of zero.
  The charts fill from the update on. A read that changes nothing on an open
  page no longer sends it anything
  ([review rounds](../packages/hub/README.md#review-rounds)).
