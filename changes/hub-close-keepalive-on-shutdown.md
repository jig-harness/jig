---
release:
  hub: patch
---

### Fixed

- The Hub closes keep-alive connections promptly on `SIGTERM` instead of waiting
  for the listener drain timeout, and bounds listener draining to 80% of the
  remaining shutdown budget so earlier teardown does not consume the reserve
  for closing storage and flushing logs.
