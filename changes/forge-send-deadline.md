---
release: patch
---

### Fixed

- A cancelled or expired drive read can no longer start a GitHub request
  after waiting for identity discovery, pacing, or budget admission.
