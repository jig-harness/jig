---
release: patch
---

### Fixed

- Dispatcher ticks reuse the authenticated GitHub login on the host until the credential changes, saving a repeated forge request.
