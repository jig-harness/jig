---
release: patch
---

### Fixed

- When every repository read is refused, the dispatcher exits unsuccessfully and `jig doctor` reports the tick as unhealthy. A pre-reset rate limit behind that exit does not accumulate a separate host-failure alert streak.
