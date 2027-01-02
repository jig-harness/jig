---
release:
  harness: patch
---

### Fixed

- `/jig:followup` leaves for a person each Linear item a merged pull request
  contributes to whose key the branch carries and that was completed at or
  after the merge, archived or not: the tracker's integration may have closed
  it by the branch name. A merge time that does not read as a timestamp counts
  as unknown, so such an item is left for a person too, and its report says
  the merge time is unknown.
