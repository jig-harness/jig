---
release:
  hub: patch
---

### Fixed

- Push notifications could stop after a push service returned a server error
  and its recovery check hung. The Hub now tries the service again after its
  usual wait, so notices can resume without a restart.
