---
release:
  hub: patch
---

### Fixed

- The start of a Hub whose recovery log is a file takes much less memory when
  the log is long: with 4.8 million small payloads, about half as much.
  The README names how much to allow for a log of a given length. What a start
  checks is unchanged.
