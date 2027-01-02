---
release:
  hub: patch
---

### Fixed

- A Hub shutdown no longer waits past its Web Push share for a delivery pass
  still waiting on storage readiness, and work left behind cannot touch the
  delivery store or Hub storage once they close.
