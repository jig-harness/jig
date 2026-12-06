---
release: patch
---

### Fixed

- A signed hub rate limit now holds the shared request budget until both the hub's retry delay and the transport's fallback have elapsed.
