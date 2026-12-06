---
release: patch
---

### Fixed

- The hub keeps each host read within 1 MiB. The dispatcher requests deferred pull requests in another page and reads individually oversized pull requests on the forge.
