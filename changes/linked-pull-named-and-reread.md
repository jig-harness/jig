---
release:
  hub: patch
---

### Changed

- A hosted Hub that refuses a person's dispatch or retry with `pull-open` now
  names each pull request in the way (`owner/name#number`) and says whether it
  is open or changed since the Hub read it. Before, the refusal carried only
  its code. A pull request that changed since the Hub last read it is read
  again first (up to four per request), so one that was closed meanwhile no
  longer holds the issue back until the next read; one that cannot be read
  keeps the issue from starting.
