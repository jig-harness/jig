---
release:
  harness: patch
---

### Fixed

- A tracker issue read now accepts an abort signal and passes it to the GitHub, Jira and Linear transports, so a caller that supplies one can cancel a read still in flight instead of waiting for it to finish. A read of Linear's estimate scale that several callers share is cancelled once all of them have stopped.
