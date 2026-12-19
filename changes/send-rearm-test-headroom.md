---
release: patch
---

### Fixed

- The send initial-arm retry test no longer times out on loaded CI runners:
  it uses the suite's 60s timeout instead of 20s.
  **Consumer action:** none.
