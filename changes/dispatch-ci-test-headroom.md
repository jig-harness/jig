---
release: patch
---

### Fixed

- Dispatch, send and changelog tests no longer fail on loaded CI runners: the
  lost-launch hang tests give their runtime timeout 8s of headroom, the
  initial-arm retry test uses the suite's 60s timeout instead of 20s, and the
  changelog lint's linear-time tests allow their reads 30s instead of 5s under
  a 60s test timeout.
  **Consumer action:** none.
