---
release: patch
---

### Fixed

- Enrolled dispatchers can use the hub's background freshness bound for idle
  pull requests even when their comments must be listed on the forge. The hub
  checks all authors' comments for possible drive activity before the dispatcher
  can rely on its idle flag.
