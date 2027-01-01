---
release: patch
---

### Fixed

- Most damaged stored records of a single issue or pull request no longer stop
  the Hub's notices to all devices. The others go out as usual. The damaged item
  gets none, and the next look leaves it out of the number of ready ones; the log
  names it with `hub.work-unreadable` at most once an hour for each attempt. Once
  the record is whole again, the next change or full read of that item sends its
  notice. A damaged hold, a damaged request for one more round and damage in the
  write that opened a pull request still stop all notices. So does a failure of
  the disk or the database: the Hub keeps its place and goes on once it is over.
