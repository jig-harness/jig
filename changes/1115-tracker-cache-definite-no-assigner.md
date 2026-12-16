---
release: patch
---

### Fixed

- A served GitHub or Jira item whose assignment history holds no matching user assignment is no longer read again on every dispatch tick. The answer is kept with the item's update time and reported with the same reason until the item changes; a failed, rate-limited or malformed history read is still read again on the next tick. **Consumer action:** none.
