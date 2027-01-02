---
release:
  hub: patch
---

### Fixed

- A host shutdown returns an issue's spent try immediately when the attempt
  has no proposal or unsettled write. An issue gets one retry shared between
  clean shutdowns and expired leases.
