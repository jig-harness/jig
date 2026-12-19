---
release: patch
---

### Fixed

- The send initial-arm retry test no longer times out on loaded CI runners:
  it uses the suite's 60s timeout instead of 20s.
  **Consumer action:** none.
- The dispatch re-drive tests that wait out a lost launch no longer fail their
  identity check on loaded CI runners: their runtime timeout is 10s instead of
  2s, leaving the identity resolver's spawn room.
  **Consumer action:** none.
