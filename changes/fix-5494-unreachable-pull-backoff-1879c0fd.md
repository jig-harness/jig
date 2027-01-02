---
release:
  hub: patch
---

### Fixed

- A pull request whose reading gets no answer on one request now waits longer
  each time before the Hub reads it again (one minute first, doubling up to an
  hour), matching server faults, instead of being read on every 30-second pass.
  After a general outage, waiting pull requests are read again within a few
  minutes of the first good answer from the same source, including after a Hub
  restart, while a new delivery still ends the wait at once.
