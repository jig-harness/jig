---
release: patch
---

### Fixed

- Hub administrative commands identify the hub user by numeric user ID, so
  they work in the hub image with `USER` unset. For hubs run outside Jig's
  installer, `jig doctor hub` explains which installation checks it skips
  and still checks the hub's settings, interfaces and webhooks.
