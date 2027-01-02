---
release:
  harness: patch
  hub: patch
---

### Fixed

- When a host declines an offer before claiming it, the Hub can offer the work
  to another host immediately. If the work has to wait, Work shows the latest
  decline reason.
