---
release:
  harness: patch
---

### Fixed

- The Hub dispatcher can read runner limits when started from a directory that contains its harness installation. A refused limits check reports the reason once per runner and work can still proceed. **Consumer action:** none.
