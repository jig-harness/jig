---
release:
  hub: patch
---

### Fixed

- The Hub batches related Work reads and yields while preparing a large dashboard snapshot so host requests and webhooks can continue.
