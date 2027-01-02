---
release:
  hub: patch
---

### Fixed

- The Hub README describes the limit on automatic takeover separately from
  repair scheduling: three repair places pause automatic takeover of listed
  authors' pull requests, while the round scheduler still offers due rounds of
  taken-over pull requests to eligible hosts according to their slots. The
  manual `take-over` command remains available while all three places are held.
