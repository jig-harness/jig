---
release: patch
---

### Fixed

- The standalone launcher passes a stop signal on to the harness when it
  arrives while the harness is starting, instead of ending with the signal
  and leaving the harness running.
