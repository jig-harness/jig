---
release:
  harness: minor
---

### Added

- The dispatcher's publisher accepts `tokenFiles` to name a separate GitHub
  token file per repository owner for pushes and pull requests, keeping each
  owner's requests to its own credential
  ([setup](../packages/hub/README.md#configuring-the-sources)).
