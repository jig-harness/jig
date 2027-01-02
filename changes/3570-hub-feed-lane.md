---
release:
  hub: patch
---

### Fixed

- A Hub with more than about 30 machines no longer refuses some of them with
  `hub-busy`. Machines wait for news on requests that stay open for up to 30
  seconds, and those took the places that claims and status reports need. They
  now have places of their own, for up to 128 machines.
