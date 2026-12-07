---
release: patch
---

### Fixed

- Hub webhook intake yields while waiting for SQLite writes, so enrolled hosts can still read their copies during contention. Host reads load targets together by partition, and the dispatcher caps concurrent requests for merged pull request copies, each page keeping its own call budget while it waits for a place in the pool.
