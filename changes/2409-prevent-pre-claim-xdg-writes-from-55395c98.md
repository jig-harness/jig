---
release: patch
---

### Fixed

- Dispatch can start fresh OpenCode provider accounts. The identity probe,
  tracker probe, and launch wrapper keep their caches and state outside the
  account directory. The OpenCode stage gets its isolated directories after
  Jig claims the account directory.
