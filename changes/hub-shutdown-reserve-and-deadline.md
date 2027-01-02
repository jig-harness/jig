---
release:
  hub: patch
---

### Fixed

- The Hub preserves its full post-listener shutdown reserve when earlier
  teardown consumes part of `shutdownMs`, and cancels the shutdown deadline
  timer once `hub.stopped` has flushed so late socket teardown cannot trigger
  a `SIGKILL` after an orderly stop.
