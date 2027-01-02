---
release:
  hub: patch
---

### Fixed

- The hub checks only effect states that can keep a restored hub in quarantine. It skips records whose effects are already settled.
