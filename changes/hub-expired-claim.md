---
release:
  hub: patch
---

### Fixed

- When a lost claim reply is replayed after its lease expires, the Hub frees
  the issue if the attempt never reserved an effect.
