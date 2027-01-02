---
release:
  hub: patch
---

### Fixed

- The Hub no longer hands a repair round to a person because the Hub itself
  could not read the pull request for an hour. The round goes on after the next
  full read. Work and Health say since when a pull request has not been read
  and when the next try is due.
