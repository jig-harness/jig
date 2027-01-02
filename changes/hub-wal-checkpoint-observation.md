---
release:
  hub: patch
---

### Fixed

- The hub reports slow database checkpoints separately from the request or scheduled pass that triggered them. Health still measures the full time the loop was blocked.
