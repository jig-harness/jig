---
release: patch
---

### Fixed

- One damaged record of a work item no longer takes the whole Work page and
  the work list away from everybody. The item stays in its place and says that
  Jig can't read it, and every other item is shown as before. The Hub's log
  names the item and its attempt once (`hub.work-unreadable`), and once more
  when it can be read again. Retry, hold, stop and merge still refuse to act on
  a damaged record, totals such as Health's still end with an error until it is
  repaired, and so does every read while the disk or the database fails.
