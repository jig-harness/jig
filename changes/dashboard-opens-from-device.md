---
release:
  hub: patch
---

### Fixed

- Relay opens the last installed dashboard build when the Hub or private connection is slow.
  The list shows when it was last confirmed and reconnects automatically. The trusted front
  logs the duration and path of a page request that ends in 502 or 504.
