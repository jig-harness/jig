---
release: patch
---

### Fixed

- When every repository read is refused, the dispatcher exits unsuccessfully and `jig doctor` reports the tick as unhealthy.
