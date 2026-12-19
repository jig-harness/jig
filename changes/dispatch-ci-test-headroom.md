---
release: patch
---

### Fixed

- Dispatch and send tests no longer fail on loaded CI runners: the lost-launch
  hang tests give their runtime timeout 8s of headroom, and the initial-arm
  retry test uses the suite's 60s timeout instead of 20s.
  **Consumer action:** none.
