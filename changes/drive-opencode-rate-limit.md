---
release: patch
---

### Fixed

- OpenCode provider rate limits and OpenCode Go allowance limits now stop
  failed review and repair passes as quota walls. A drive waits through a
  short reported reset and records a quota park when it cannot wait.
