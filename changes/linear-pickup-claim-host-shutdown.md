---
release:
  harness: patch
---

### Fixed

- When a host stops a running Linear pickup, it takes back the claim's state
  and assignment before releasing the lease so the Hub can offer the returned
  attempt again. State and assignment changes made by a person are kept.
