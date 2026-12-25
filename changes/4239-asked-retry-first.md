---
release: patch
---

### Added

- The Hub now offers a retry that a person asked for before newer automatic
  work, such as a repair round or another issue. While no machine has room for
  it, the retry stays queued, Work says since when it waits, and the next slot
  that it could use is left to it. A retry that has waited four hours is logged
  once as `hub.retry-waiting`. Work also says when a retry was overtaken: the
  issue was closed, a pull request for it came first, or the follow-up was done
  elsewhere. A retry that a service asked for keeps its turn as before.
