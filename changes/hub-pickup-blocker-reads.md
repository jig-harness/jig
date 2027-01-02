---
release:
  hub: patch
---

### Fixed

- The hub looks up missing dependencies directly before evaluating pickups. It reads each candidate’s full state only when deciding whether to offer it.
